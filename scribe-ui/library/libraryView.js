
import scribeLib from '../../scribe.js';
import { saveAs } from '../../js/utils/miscUtils.js';
import { IMAGE_EXTENSIONS, IMAGE_MIME_TYPES } from '../../js/import/import.js';
import { TEXT_MARKUP_ANNOT_TYPES } from '../../js/addHighlights.js';
import { filesFromDropEvent } from '../js/dragAndDrop.js';
import { shortcutLabel } from '../js/platform.js';
import { MENU_PLATE_CSS, MENU_ROW_CSS, MENU_SEP_CSS } from '../js/controls/menuStyles.js';
import { createDropdown } from '../js/controls/dropdown.js';
import { createFinderBar } from './libraryFinderBar.js';
import { findText, goToMatch } from '../js/viewerSearch.js';
import { CM_COPY_SVG } from '../js/viewerCanvasInteraction.js';
import { filesNamedForPdf, openDocumentFromFile, pdfFromImages } from '../js/controls/tools.js';
import {
  LibraryStore, folderNameProblem, handleDocs, sameEntry, titleOf,
  hashBytes, previewId, previewKeysOf,
} from './libraryStore.js';
import { PortfolioStore } from './portfolioStore.js';
import { createSearchClient } from './search/searchClient.js';
import {
  LibraryIngest, renderCover, coverOf, PRISTINE_COVER,
} from './libraryIngest.js';
import { DocSessions } from './docSession.js';
import { makeIconButton } from '../js/controls/toolbar.js';
import { barIcon, slotIcon } from '../js/controls/icons.js';
import { createDocLoads, openLibraryDoc } from './libraryDocLoads.js';
import { writeSavedDoc } from '../../js/export/writeSavedDoc.js';
import { gs } from '../../js/generalWorkerMain.js';
import { writePdf } from '../../js/export/pdf/writePdf.js';
import { mergePdfs } from '../../js/export/pdf/mergePdfs.js';
import { PageMetrics } from '../../js/objects/pageMetricsObjects.js';
import { createResultsView } from './libraryResultsView.js';
import { FOLDER_FLY_MS, createDragReorder } from './libraryDragReorder.js';
import { flyCopies } from '../js/controls/pageReorder.js';
import { createDetailsSection } from './libraryDetailsSection.js';
import { fieldValueProblem, formatName, isBlankValue } from '../../js/docDetails.js';

/** @typedef {import('../basic-viewer/pdf-viewer.js').ViewerTab} ViewerTab */
/** @typedef {import('../basic-viewer/pdf-viewer.js').ViewerTabFields} ViewerTabFields */

// eslint-disable-next-line max-len
const FOLDER_TAB_SVG = '<svg viewBox="0 0 16 16" fill="currentColor" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M1 4a1 1 0 0 1 1-1h3.59a1 1 0 0 1 .7.29L8 5h6a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1z"/></svg>';
// Drawn on a 16-unit grid with 1.5px strokes because it is only shown at 15-18px, where a 24-unit outline thins to a hairline and its tab all but disappears.
// eslint-disable-next-line max-len
const FOLDER_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M1.75 4.5a.75.75 0 0 1 .75-.75h3.1l1.75 2h6.15a.75.75 0 0 1 .75.75v6a.75.75 0 0 1-.75.75H2.5a.75.75 0 0 1-.75-.75z"/></svg>';
// eslint-disable-next-line max-len
const FOLDER_ELSEWHERE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M1.75 4.5a.75.75 0 0 1 .75-.75h3.1l1.75 2h6.15a.75.75 0 0 1 .75.75v6a.75.75 0 0 1-.75.75H2.5a.75.75 0 0 1-.75-.75z"/><rect x="1" y="8" width="7" height="7" rx="1.5" fill="currentColor" stroke="var(--scribe-surface)" stroke-width="1"/><path d="M3.25 12.75l2.5-2.5M3.75 10.25h2v2" stroke="var(--scribe-surface)" stroke-width="1.5"/></svg>';
// eslint-disable-next-line max-len
const FILE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M6.5 3.5h7l5 5v11a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M13.5 3.5v5h5"/></svg>';
// Matches FOLDER_SVG's grid and stroke, for the start screen, where the two sit side by side.
// eslint-disable-next-line max-len
const FILE_16_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M3.75 2.5a.75.75 0 0 1 .75-.75h4.9l2.85 2.85v8.9a.75.75 0 0 1-.75.75H4.5a.75.75 0 0 1-.75-.75z"/><path d="M9.4 1.75v2.85h2.85"/></svg>';
// eslint-disable-next-line max-len

const FIELD_SEARCH_SVG = slotIcon('search16');
const FIELD_CLEAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';
const SORT_SVG = slotIcon('sort18');
const CHEVRON_SVG = slotIcon('chevron12', 'chev');
const PLUS_SVG = slotIcon('plus18');

// A PDF portfolio, drawn as two stacked sheets.
// Stroked at 24 for rows and cards, and filled at 16 for the pinned tab, as the document library's own glyph is.
// eslint-disable-next-line max-len
const PORTFOLIO_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M8 4.5h9a1.5 1.5 0 0 1 1.5 1.5v9.5"/><rect x="4.5" y="8" width="11" height="12" rx="1.5"/><path d="M7.5 12.5h5M7.5 15.5h5"/></svg>';
// eslint-disable-next-line max-len
const PORTFOLIO_TAB_SVG = '<svg viewBox="0 0 16 16" fill="currentColor" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><rect x="5.5" y="2" width="8" height="9" rx="1" opacity=".55"/><rect x="2.5" y="5" width="8" height="9.5" rx="1"/></svg>';
// Menu rows take the app menu's icon set, drawn on a 16-unit grid for the 16px box.
// The other glyphs in this file are drawn for other sizes and weigh differently in a menu row.
const MENU_REVEAL_SVG = slotIcon('window16');
const MENU_FOLDER_SVG = slotIcon('folderOpen16');
const MENU_FOLDER_PLUS_SVG = slotIcon('folderPlus16');
const MENU_PAGE_SVG = slotIcon('page16');
const MENU_PAGES_SVG = slotIcon('pages16');
const MENU_IMPORT_SVG = slotIcon('import16');
const MENU_REFRESH_SVG = slotIcon('refresh16');
const MENU_STORAGE_SVG = slotIcon('drawers16');
const MENU_CLOSE_SVG = slotIcon('close16');
const MENU_PAUSE_SVG = slotIcon('pause16');
const MENU_RESUME_SVG = slotIcon('play16');
const MENU_RECOGNIZE_SVG = slotIcon('recognize16');
// eslint-disable-next-line max-len
const MENU_CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 12.5l4.3 4.3L18.5 7.5"/></svg>';
const VIEW_GRID_SVG = slotIcon('grid16');
const VIEW_LIST_SVG = slotIcon('list16');
const VIEW_COMPACT_SVG = slotIcon('compact16');

const BACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';

// ScribeDoc methods that mutate persisted state.
/** SVG markup for each searchability ring state in a 16-unit viewBox. */
const TEXT_RING_SVG = {
  unsearchable: '<circle class="rg" cx="8" cy="8" r="6.25"/><circle class="dot" cx="8" cy="8" r="2.05"/>',
  failed: '<circle class="rg" cx="8" cy="8" r="6.25"/><path class="stem" d="M8 4.65V8.35"/><circle class="pt" cx="8" cy="10.95" r="0.85"/>',
  queued: '<circle class="rg" cx="8" cy="8" r="6.25"/><path class="hands" d="M8 4.9V8l2.0 1.25"/><rect class="stop" x="6" y="6" width="4" height="4" rx="0.8"/>',
  active: '<circle class="trk" cx="8" cy="8" r="6.25"/><circle class="arc" cx="8" cy="8" r="6.25" pathLength="100"/><circle class="dot" cx="8" cy="8" r="1.65"/>'
    + '<rect class="stop" x="6" y="6" width="4" height="4" rx="0.8"/>',
  done: '<circle class="rg" cx="8" cy="8" r="6.25"/><path class="chk" d="M5.2 8.2L7.1 10.1L10.9 6.0" pathLength="10"/>',
};

const MUTATOR_METHODS = [
  'addHighlights', 'addFreeText', 'addShapes', 'addTextAnnots', 'addRedactions', 'removeRedactions',
  'clearHighlights', 'clearShapes', 'clearTextAnnots', 'addLinks', 'removeLinks',
  'addBookmark', 'renameBookmark', 'setBookmarkDest', 'moveBookmark', 'removeBookmarks', 'replaceOutline',
  'deletePage', 'deletePages', 'movePage', 'movePages', 'copyPages', 'duplicatePages', 'insertPages', 'rotatePages',
  'deleteTextLines', 'replaceTextLine', 'editWords', 'deleteGraphics', 'deleteImages', 'setFormValue',
  'addInk', 'addScribeFillSignImage', 'addFillText', 'syncFillText',
  'undo', 'redo',
];

const COLUMN_STORAGE_KEY = 'scribe-library-column';
/** The folder column's width beside open documents, in px, and the bounds its edge can drag it to. */
const COLUMN_DEFAULT_W = 260;
const COLUMN_MIN_W = 200;
const COLUMN_MAX_W = 680;
/** The folder column may take at most this share of the viewer's width. */
const COLUMN_MAX_SHARE = 0.55;
/** How long a content query may run before the sub-search bar shows its progress hairline. */
const SEARCH_SLOW_MS = 60;
/** Typing pause before showing partial results for an unfinished short word in place of the held results. */
const SEARCH_PAUSE_MS = 400;
const VIEW_STORAGE_KEY = 'scribe-library-view';
const OTHERS_STORAGE_KEY = 'scribe-library-others';
const COLS_STORAGE_KEY = 'scribe-library-cols';
const DETAILS_STORAGE_KEY = 'scribe-library-details';
/** Storage key for the id of the root folder that was open when the app last ran. */
const OPEN_FOLDER_KEY = 'scribe-library-open-folder';
const REVEAL_UNKNOWN_HINT = 'Available after the folder is picked again with Open Another Folder…';
const RESUME_STORAGE_KEY = 'scribe-library-resume';

/**
 * @typedef {Object} LibraryInstanceOptions
 * @property {'library'|'portfolio'} kind
 * @property {string} name - Fallback title before a root folder is connected, or a portfolio's display name.
 * @property {string} glyph - Icon for the column header and a portfolio's pinned tab.
 * @property {?Object} [store] - A store to open at once; the document library connects its own folder instead.
 * @property {'grid'|'list'|'compact'} [viewDefault]
 * @property {boolean} [showOthersDefault]
 * @property {boolean} [persistPrefs] - Read and write the view, column, folder-column and other-files preferences in localStorage.
 * @property {boolean} [readOnly] - No file drops, folder operations, New menu or Refresh.
 * @property {string} [emptyText]
 * @property {?string} [initialRelPath] - The file to select and preview once the store is open.
 * @property {?string} [libraryHash] - When a document library entry opened this instance: that entry's hash, so it is not opened twice.
 * @property {?number} [libraryOwner] - With `libraryHash`, the document library instance the entry belongs to.
 * @property {() => void} [onClose] - Mounted as a close control on the pinned tab.
 * @property {?Object} [engineSettings]
 */

/**
 * A document library's recognition status for one of its tabs.
 * @typedef {Object} RecognitionStatus
 * @property {?number} pages - Pages a run would send to the engine, or null until the entry is indexed.
 * @property {number} pageCount
 * @property {boolean} layerTrusted
 * @property {boolean} queued
 * @property {boolean} waiting - Queued and not yet running.
 * @property {?('index'|'other'|'queue')} waitingOn - What a waiting document waits for: its own index, another document's run, or its turn in the queue.
 * @property {boolean} recognized - A saved recognition exists.
 * @property {boolean} textFile - The text came from an OCR file beside the PDF.
 */

/**
 * @typedef {Object} LibraryInstance
 * @property {'library'|'portfolio'} kind
 * @property {?string} libraryHash
 * @property {?number} libraryOwner
 * @property {() => boolean} visible
 * @property {() => void} focusSearch
 * @property {() => void} [close] Portfolio views only: close the view.
 * @property {() => boolean} [connected] Document library only: whether a root folder is connected.
 * @property {() => Promise<void>} [openFolder] Document library only: pick a root folder and open it as the document library.
 * @property {() => Promise<boolean>} [rebuildIndex] Document library only: re-index every document in the document library from an empty index.
 * @property {() => ('running'|'paused'|'idle')} [indexingState] Document library only: whether bulk indexing is running, paused, or idle.
 * @property {() => void} [toggleIndexingPause] Document library only: pause or resume bulk indexing.
 * @property {() => {state: 'running'|'paused'|'none'|'idle', docs: number, pages: number}} [recognitionMenu]
 *   Document library only: status and pending document and page counts for the document library recognition menu item.
 * @property {() => void} [runRecognitionRow] Document library only: run the document library recognition menu action.
 * @property {() => ?boolean} [autoRecognize] Document library only: whether automatic recognition is on, or null where it is not offered.
 * @property {() => void} [toggleAutoRecognize] Document library only: turn automatic recognition on or off.
 * @property {(tab: ViewerTab) => ?RecognitionStatus} [recognitionOf]
 *   Document library only: recognition status for a tab belonging to this document library, or null for tabs from elsewhere.
 * @property {(tab: ViewerTab, run?: import('./libraryIngest.js').RecognizeTask['run']) => void} [requestRecognize] Document library only: queue the tab's document ahead of any batch.
 * @property {(tab: ViewerTab) => void} [cancelRecognize] Document library only: remove the tab's document from the queue and abort its run.
 * @property {(tab: ViewerTab, saved: Promise<unknown>) => boolean} [keepRecognizing]
 *   Document library only: hand a closing tab's document over to its active recognition run.
 *   Returns true when the run took ownership so the caller must not close the document.
 * @property {(langs: string[]) => void} [setRecognizeLangs] Document library only: save the recognition languages for the open document library.
 * @property {() => void} [openStorage] Document library only: show the storage sheet for the connected root folder.
 * @property {() => Promise<void>} [closeFolder] Document library only: close the root folder and any documents open from it.
 * @property {(tab: ?{libraryOwner?: number, libraryHash?: string, libraryRelPath?: string}) => boolean} [ownsTab]
 *   Document library only: whether a tab holds a document from the open document library.
 * @property {() => string} [closeFolderLabel] Document library only: label for the Close Folder command, including the count of open documents.
 * @property {() => string} [folderName] Document library only: the open root folder's name.
 * @property {() => ?string} [folderId] Document library only: the open root folder's registry id.
 * @property {() => void} [syncFoldersOpenElsewhere] Document library only: reorder and redraw the Recent list once the folders other windows hold change.
 * @property {(tab: Object, toIndex: ?number) => Promise<void>} [copyTabIntoFolder] Document library only: copy a freestanding tab's PDF into the connected folder and associate the tab with that folder.
 * @property {(files: File[], target?: {group?: 0|1, move?: boolean}) => Promise<File[]>} [openDroppedFromFolder]
 *   Document library only: open the dropped PDFs that already live in the folder as the folder's documents, and return the files left to place.
 * @property {(tab: Object) => void} [showTab] Document library only: show the folder view with the tab's document selected.
 * @property {(hash: string, path: ?string, target?: {group?: 0|1, preview?: boolean, program?: boolean, pageN?: number, openAddress?: string})
 *   => Promise<?{tab: Object, changed: boolean}>} [openByHash]
 *   Document library only: open the folder's document with this hash into the group `target` names, and return its tab.
 *   With no such hash it opens the document at `path` and sets `changed`.
 * @property {(tab: {libraryRelPath?: string, libraryHash?: string}) => ?{label: string, disabled: boolean, onPick: () => void}} [fileManagerRow]
 *   Document library only: the row of a tab's context menu that shows the tab's document in the system's file manager.
 * @property {() => void} positionSurface Reposition the view after the top bars change.
 * @property {() => void} show
 * @property {() => void} hide
 * @property {() => boolean} covering Whether the view fills the document area, as it does with no document open.
 * @property {() => number} columnWidth Width the view takes at the window's left edge as the folder column, or 0 when not shown as a column.
 * @property {(node: Node) => boolean} containsNode
 * @property {(e: DragEvent) => ?{rect: DOMRect, text: string}} fileDropTarget Area and label to highlight for a dragged file when dropping at the event's point adds it to the document library.
 * @property {(e: DragEvent) => Promise<void>} takeFileDrop Import dropped files accepted by `fileDropTarget` into the current location in the document library.
 * @property {() => void} phoneUiChanged
 * @property {() => void} docOpened The viewer put a tab's document on screen.
 * @property {() => void} showingChanged The group to the right showed another document or closed.
 * @property {() => void} [sessionEnded] Document library only: notify that a tab's editing session was saved or discarded so a waiting recognition run can start.
 * @property {() => void} emptied
 * @property {(tab: ?Object, options?: {lift?: boolean}) => Promise<void>} saveTabIfDirty Checkpoint one tab's saved work unless an active session holds writes back (`lift` overrides the hold).
 * @property {(hash: ?string) => ?string} coverUrlFor The cover image URL a document's card shows, when one is loaded.
 * @property {ReturnType<typeof createSearchClient>} engine
 * @property {?LibraryIngest} ingest
 * @property {(options?: {resume?: boolean}) => Promise<void>} saveAllDirty
 * @property {() => void} [syncResume] Document library only: write this window's root folder and tab state to resume storage when this window becomes the active resume target.
 * @property {() => Promise<Object>} [searchStats] Return diagnostic counts and index statistics from the search worker.
 * @property {() => void} destroy
 */

/**
 * One item a drop or a Move to... moved, kept while the move can be taken back.
 * A folder's `index` is its place among its old siblings, for the placeholder that keeps its slot.
 * @typedef {{kind: 'doc', from: string, to: string, hash: string, arrivedBefore: ?number} | {kind: 'dir', from: string, to: string, index: number}} LibraryMove
 */

/** List-view columns, left to right, per view mode. */
const LIST_COLUMNS = {
  list: [{ min: 180 }, { min: 58 }, { min: 66 }, { min: 104 }, { min: 112 }],
  compact: [{ min: 180 }, { min: 58 }, { min: 66 }, { min: 104 }, { min: 112 }, { min: 76 }],
};
/** Name's minimum width in the folder column's Compact view. */
const COLUMN_COMPACT_NAME_MIN = 150;

/**
 * Name's minimum width in the folder column's List view.
 * Kept wide enough that the Pages column does not fit beside Name at the default 260px column width.
 */
const COLUMN_LIST_NAME_MIN = 195;
/**
 * How far past its box a row's title may run and still be shown whole.
 * It must not exceed the name cell's side padding, past which the cell clips the title with no ellipsis.
 */
const SNUG_OVERFLOW_PX = 8;

/**
 * Column indexes in the order they are dropped when space runs out, by form and view.
 */
const COL_DROP_ORDER = {
  full: { list: [1, 2, 4, 3], compact: [1, 2, 5, 4, 3] },
  column: { list: [4, 3, 2, 1], compact: [4, 3, 5, 2, 1] },
};

const SORT_DEFAULT_DIR = {
  name: 1, added: -1, opened: -1, pages: 1, size: -1, custom: 1,
};

/** The field kinds a list can be narrowed or grouped by. */
const FILTER_KINDS = new Set(['choice', 'choices', 'names', 'date', 'bool']);
/** Sentinel key for documents with no value in the filtered or grouped field. */
const NO_VALUE = '\u0000none';

/** Shared collator for natural-numeric name sorting. */
const nameCollator = new Intl.Collator(undefined, { numeric: true });
/** Formats the dates of the list views. */
const listDateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/**
 * Format a byte count as display text.
 * @param {number} n
 * @param {2 | 3} [digits] - Maximum significant digits for MB and GB sizes under 100.
 */
const fmtBytes = (n, digits = 3) => {
  /** @param {string} s */
  const trim = (s) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);
  // 1000-byte units match what Finder shows for the same file.
  if (n < 999500) return `${n ? Math.max(1, Math.round(n / 1000)) : 0} KB`;
  if (n < 999500000) {
    const mb = n / 1e6;
    return `${mb < (digits === 2 ? 9.95 : 99.95) ? trim(mb.toFixed(1)) : Math.round(mb)} MB`;
  }
  const gb = n / 1e9;
  if (digits === 2) return `${gb < 9.95 ? trim(gb.toFixed(1)) : Math.round(gb)} GB`;
  return `${gb < 9.995 ? trim(gb.toFixed(2)) : gb < 99.95 ? trim(gb.toFixed(1)) : Math.round(gb)} GB`;
};
/** Formats page counts and folder tallies with the locale's thousands grouping. */
const countFormat = new Intl.NumberFormat();

let instanceCounter = 0;

const AUTOSAVE_INTERVAL_MS = 60000;
/** Maximum time teardown waits for the search index to flush pending writes. */
const TEARDOWN_FLUSH_MS = 500;

let stylesInjected = false;
const addLibraryStyles = () => {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.textContent = `
.scribe-pdf-viewer .scribe-library-surface { position: absolute; left: 0; right: 0; bottom: 0; z-index: 30; background: var(--scribe-canvas); color: var(--scribe-ink); display: flex; flex-direction: column; overflow: hidden; font-size: 14px; }
.scribe-pdf-viewer .scribe-library-surface { -webkit-user-select: none; user-select: none; }
.scribe-pdf-viewer .scribe-library-surface input, .scribe-pdf-viewer .scribe-library-surface textarea, .scribe-pdf-viewer .scribe-library-surface [contenteditable] { -webkit-user-select: auto; user-select: auto; }
.scribe-pdf-viewer .scribe-library-bar-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.scribe-pdf-viewer .scribe-library-bar-controls { display: flex; align-items: center; gap: 8px; min-width: 0; }
.scribe-pdf-viewer .scribe-library-bar-controls > * { flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-bar-controls .scribe-library-field { flex: none; width: 320px; min-width: 0; }
.scribe-pdf-viewer .scribe-library-bar-controls .scribe-library-search { width: 100%; min-width: 0; flex: 1; }
.scribe-pdf-viewer .scribe-library-field { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; margin-left: auto; background: var(--scribe-sunken); border: 1px solid var(--scribe-line-strong); border-radius: 5px; box-sizing: border-box; }
.scribe-pdf-viewer .scribe-library-field:focus-within { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-field > svg { width: 16px; height: 16px; color: var(--scribe-ink-3); flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-search { border: none; background: none; outline: none; color: var(--scribe-ink); font: inherit; font-size: 13px; width: 170px; padding: 0; text-align: left; text-overflow: ellipsis; caret-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-search::placeholder { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-clear { display: none; width: 17px; height: 17px; padding: 2px; border: none; background: none; color: var(--scribe-ink-3); cursor: pointer; border-radius: 4px; }
.scribe-pdf-viewer .scribe-library-field.has-text .scribe-library-clear { display: block; }
.scribe-pdf-viewer .scribe-library-clear:hover { color: var(--scribe-ink); background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-clear svg { width: 100%; height: 100%; display: block; }
.scribe-pdf-viewer .scribe-library-hbtn { display: inline-flex; align-items: center; gap: 7px; height: 28px; padding: 0 10px; border-radius: 7px; border: none; background: none; color: var(--scribe-ink-2); font: inherit; font-size: 13px; cursor: pointer; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-hbtn:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-hbtn svg { width: 18px; height: 18px; flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-hbtn svg.chev { width: 12px; height: 12px; margin-left: -2px; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-sort-lbl { display: inline-grid; text-align: left; flex: 1 1 auto; }
.scribe-pdf-viewer .scribe-library-add-lbl { flex: 1 1 auto; }
.scribe-pdf-viewer .scribe-library-sort-lbl > span { grid-area: 1 / 1; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-sort-lbl .ghost { visibility: hidden; }
.scribe-pdf-viewer .scribe-library-hicon { width: 28px; height: 28px; padding: 3px; border-radius: 7px; border: none; background: none; color: var(--scribe-ink-2); cursor: pointer; }
.scribe-pdf-viewer .scribe-library-hicon:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-hicon svg { width: 100%; height: 100%; display: block; }
.scribe-pdf-viewer .scribe-library-hicon.on { color: var(--scribe-accent); background: var(--scribe-active); }
.scribe-pdf-viewer .scribe-library-hicon:disabled { color: var(--scribe-ink-3); opacity: .45; cursor: default; }
.scribe-pdf-viewer .scribe-library-hicon:disabled:hover { background: none; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-sort { position: relative; display: inline-flex; }
.scribe-pdf-viewer .scribe-library-menu { position: absolute; top: calc(100% + 6px); right: 0; z-index: 30; min-width: 178px; ${MENU_PLATE_CSS} }
.scribe-pdf-viewer .scribe-library-menu-item { display: flex; align-items: center; gap: 9px; cursor: pointer; ${MENU_ROW_CSS} }
.scribe-pdf-viewer .scribe-library-menu-item:hover, .scribe-pdf-viewer .scribe-library-menu-item:focus { background: var(--scribe-hover); outline: none; }
.scribe-pdf-viewer .scribe-library-menu-item svg { width: 16px; height: 16px; color: var(--scribe-accent); visibility: hidden; flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-menu-item.on svg { visibility: visible; }
.scribe-pdf-viewer .scribe-library-menu-sep { ${MENU_SEP_CSS} }
.scribe-pdf-viewer .scribe-library-new-menu .scribe-library-menu-item svg { visibility: visible; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-title-menu { left: 0; right: auto; }
.scribe-pdf-viewer .scribe-library-cols-menu { right: auto; z-index: 100; width: max-content; }
.scribe-pdf-viewer .scribe-library-seg { display: inline-flex; height: 28px; box-sizing: border-box; border: 1px solid var(--scribe-line-strong); border-radius: 7px; overflow: hidden; background: var(--scribe-sunken); }
.scribe-pdf-viewer .scribe-library-seg button { width: 32px; border: none; background: none; color: var(--scribe-ink-3); padding: 5px 0; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.scribe-pdf-viewer .scribe-library-seg button svg { width: 16px; height: 16px; }
.scribe-pdf-viewer .scribe-library-seg button:hover { color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-seg button.on { background: var(--scribe-surface); color: var(--scribe-accent); box-shadow: inset 0 0 0 1px var(--scribe-line-strong); }
.scribe-pdf-viewer .scribe-library-btn { padding: 6px 12px; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--scribe-ink) 25%, transparent); background: var(--scribe-surface); color: var(--scribe-ink); cursor: pointer; font: inherit; font-size: 13px; }
.scribe-pdf-viewer .scribe-library-btn:hover { background: color-mix(in srgb, var(--scribe-ink) 8%, var(--scribe-surface)); }
.scribe-pdf-viewer .scribe-library-btn.primary { background: var(--scribe-accent); border-color: var(--scribe-accent); color: #fff; }
/* The job in the path bar */
.scribe-pdf-viewer .scribe-library-pathbar.busy .scribe-library-pathitem, .scribe-pdf-viewer .scribe-library-pathbar.busy .sep { display: none; }
.scribe-pdf-viewer .scribe-library-job { display: inline-flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; font-variant-numeric: tabular-nums; }
.scribe-pdf-viewer .scribe-library-pathbar.held .scribe-library-job { flex: none; margin-left: auto; }
.scribe-pdf-viewer .scribe-library-job > b { color: var(--scribe-ink); font-weight: 600; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-job > svg { width: 14px; height: 14px; flex: none; transform: rotate(-90deg); }
.scribe-pdf-viewer .scribe-library-job .trk { fill: none; stroke: color-mix(in srgb, var(--scribe-ink) 18%, transparent); stroke-width: 2; }
.scribe-pdf-viewer .scribe-library-job .arc { fill: none; stroke: var(--scribe-accent); stroke-width: 2; stroke-linecap: round; stroke-dasharray: calc(max(var(--f, 0), 0.06) * 100) 100; transition: stroke-dasharray .28s ease; }
.scribe-pdf-viewer .scribe-library-job-btn { flex: none; height: 20px; margin-right: -5px; padding: 0 7px; border: none; border-radius: 6px; background: none; color: var(--scribe-ink-2); font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-job-btn:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-job-btn:disabled { color: var(--scribe-ink-3); background: none; cursor: default; }
.scribe-pdf-viewer .scribe-library-job-btn:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-job-hair { position: absolute; left: 0; top: -1px; height: 2px; width: calc(var(--f, 0) * 100%); background: var(--scribe-accent); transition: width .28s ease; pointer-events: none; }
/* A recognizing job moves the arc and hairline every frame, so their transitions are off until the job ends. */
.scribe-pdf-viewer .scribe-library-pathbar.live .scribe-library-job .arc, .scribe-pdf-viewer .scribe-library-pathbar.live .scribe-library-job-hair { transition: none; }
.scribe-pdf-viewer .scribe-library-body { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 16px 18px; scrollbar-gutter: stable; position: relative; }
/* The windowed grid and list pin their own scroll anchor in placeBands, which the browser's would fight; the search results keep the browser's. */
.scribe-pdf-viewer .scribe-library-body.grid-mode, .scribe-pdf-viewer .scribe-library-rlist { overflow-anchor: none; }
.scribe-pdf-viewer .scribe-library-surface.column { right: auto; box-sizing: border-box; border-right: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-surface.column.closing { opacity: .55; }
.scribe-pdf-viewer .scribe-library-colhead { flex: none; background: var(--scribe-canvas); }
.scribe-pdf-viewer .scribe-library-colhead[hidden] { display: none; }
.scribe-pdf-viewer .scribe-library-coltitle, .scribe-pdf-viewer .scribe-library-colbar { display: flex; align-items: center; gap: 4px; box-sizing: border-box; border-bottom: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-coltitle { height: 31px; padding: 0 8px; }
.scribe-pdf-viewer .scribe-library-colbar { height: 36px; padding: 0 4px 0 8px; position: relative; }
.scribe-pdf-viewer .scribe-library-coltitle > [hidden], .scribe-pdf-viewer .scribe-library-colbar > [hidden], .scribe-pdf-viewer .scribe-library-colbar[hidden] { display: none; }
.scribe-pdf-viewer .scribe-library-colhead .scribe-library-hicon:focus-visible { outline: 2px solid var(--scribe-accent-ring); outline-offset: 0; }
.scribe-pdf-viewer .scribe-library-colbar > * { flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-colbar > :not(.scribe-library-hicon) + .scribe-library-hicon, .scribe-pdf-viewer .scribe-library-colbar > .scribe-library-hicon[hidden] + .scribe-library-hicon { margin-left: auto; }
.scribe-pdf-viewer .scribe-library-colhead .scribe-library-seg button { width: 28px; }
.scribe-pdf-viewer .scribe-library-colhead .scribe-library-hbtn { padding: 0 7px; gap: 5px; }
.scribe-pdf-viewer .scribe-library-colhead .scribe-library-hbtn.icon-only { padding: 0 4px; }
.scribe-pdf-viewer .scribe-library-colhead .scribe-library-sort-lbl .ghost { display: none; }
.scribe-pdf-viewer .scribe-library-colview .scribe-library-colview-glyph { display: inline-flex; }
.scribe-pdf-viewer .scribe-library-colview .scribe-library-colview-glyph svg { width: 16px; height: 16px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-body.grid-mode { padding: 10px 10px 0; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-grid { grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); justify-content: stretch; gap: 8px; margin-bottom: 14px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-card .body { padding: 6px 8px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-card .title { font-size: 11.5px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-card .meta { font-size: 11px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-section-label { margin: 2px 0 8px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-card.folder .fstrip { min-height: 0; padding: 8px 6px 7px; }
/* Sized by the card, so a narrow card's fold never waits on a script measurement. */
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-card.folder .scribe-library-fold { width: 100%; height: auto; max-width: 150px; aspect-ratio: 150 / 68; }
.scribe-pdf-viewer .scribe-library-colglyph { display: inline-flex; width: 16px; height: 16px; flex-shrink: 0; color: var(--scribe-ink-2); margin-right: 4px; }
.scribe-pdf-viewer .scribe-library-colname { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
.scribe-pdf-viewer .scribe-library-colhead .scribe-library-hicon { width: 24px; height: 24px; padding: 2px; border-radius: 6px; flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-colup { margin-left: -4px; }
.scribe-pdf-viewer .scribe-library-colbar .scribe-library-field { position: absolute; right: 32px; top: 6px; width: 24px; height: 24px; margin: 0; padding: 0 4px; border-radius: 6px; border-color: transparent; background: none; opacity: 0; visibility: hidden; overflow: clip; cursor: text; pointer-events: none; }
.scribe-pdf-viewer .scribe-library-colbar:not(.searching):has(> .scribe-library-colmore[hidden]) .scribe-library-field { right: 4px; }
.scribe-pdf-viewer .scribe-library-colbar .scribe-library-search { width: 100%; min-width: 0; flex: 1; opacity: 0; }
.scribe-pdf-viewer .scribe-library-colbar .scribe-library-clear { display: block; opacity: 0; }
.scribe-pdf-viewer .scribe-library-colbar.searching .scribe-library-field { right: 8px; width: calc(100% - 16px); height: 28px; top: 4px; padding: 0 8px; border-radius: 5px; border-color: var(--scribe-line-strong); background: var(--scribe-sunken); opacity: 1; visibility: visible; pointer-events: auto; }
.scribe-pdf-viewer .scribe-library-colbar.searching .scribe-library-field:focus-within { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-colbar.searching .scribe-library-search, .scribe-pdf-viewer .scribe-library-colbar.searching .scribe-library-clear { opacity: 1; }
.scribe-pdf-viewer .scribe-library-colbar.searching > :not(.scribe-library-field) { opacity: 0; visibility: hidden; pointer-events: none; }
@media (prefers-reduced-motion: no-preference) {
  .scribe-pdf-viewer .scribe-library-colbar { --col-move: 220ms cubic-bezier(.333333, 0, .666667, 1); --col-fade: cubic-bezier(.333333, 0, .666667, 1); }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still) .scribe-library-field { transition: width var(--col-move), right var(--col-move), height var(--col-move), top var(--col-move), padding var(--col-move), background-color var(--col-move), border-color var(--col-move), border-radius var(--col-move), opacity 160ms var(--col-fade), visibility 0s 220ms; }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still).searching .scribe-library-field { transition: width var(--col-move), right var(--col-move), height var(--col-move), top var(--col-move), padding var(--col-move), background-color var(--col-move), border-color var(--col-move), border-radius var(--col-move), opacity 160ms var(--col-fade), visibility 0s; }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still) .scribe-library-search, .scribe-pdf-viewer .scribe-library-colbar:not(.still) .scribe-library-clear { transition: opacity 120ms var(--col-fade); }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still).searching .scribe-library-search, .scribe-pdf-viewer .scribe-library-colbar:not(.still).searching .scribe-library-clear { transition: opacity 160ms var(--col-fade) 80ms; }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still) > :not(.scribe-library-field) { transition: opacity 160ms var(--col-fade) 80ms, visibility 0s; }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still).searching > :not(.scribe-library-field) { transition: opacity 120ms var(--col-fade), visibility 0s 120ms; }
  .scribe-pdf-viewer .scribe-library-colbar:not(.still).searching > .scribe-library-colsearch-btn { transition: opacity 160ms var(--col-fade), visibility 0s 160ms; }
}
.scribe-pdf-viewer .scribe-library-colsash { position: absolute; top: 0; bottom: 0; right: 0; width: 3px; cursor: col-resize; z-index: 4; touch-action: none; }
.scribe-pdf-viewer .scribe-library-colsash::before { content: ''; position: absolute; right: 0; top: 0; bottom: 0; width: 3px; background: var(--scribe-accent); opacity: 0; transition: opacity 0.08s; }
.scribe-pdf-viewer .scribe-library-colsash:hover::before { opacity: 1; transition-delay: 0.25s; }
.scribe-pdf-viewer .scribe-library-colsash.drag::before { opacity: 1; transition-delay: 0s; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-rdoc .m { display: block; margin-top: 1px; padding-bottom: 2px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-body { padding: 0; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-body.list-mode { background: var(--scribe-surface); }
.scribe-pdf-viewer .scribe-library-body::-webkit-scrollbar { width: 6px; }
.scribe-pdf-viewer .scribe-library-section-label { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; opacity: 0.6; margin: 4px 0 10px; }
/* placeBands sets a grid's height for all of its rows, drawn or not; max-content rows keep that height from squeezing the drawn rows to fit it. */
.scribe-pdf-viewer .scribe-library-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 190px)); grid-auto-rows: max-content; justify-content: center; align-content: start; gap: 14px; margin-bottom: 22px; position: relative; }
/* Border-box so placeBands can set both full band height and top spacer padding without adding them together. */
.scribe-pdf-viewer .scribe-library-grid, .scribe-pdf-viewer .scribe-library-rlist > [data-band="rows"] { box-sizing: border-box; }
.scribe-pdf-viewer .scribe-library-focus-hold { position: absolute; width: 0; height: 0; outline: none; }
.scribe-pdf-viewer .scribe-library-card { border: 1px solid color-mix(in srgb, var(--scribe-ink) 14%, transparent); border-radius: 8px; background: var(--scribe-surface); cursor: pointer; overflow: hidden; display: flex; flex-direction: column; position: relative; touch-action: pan-y; user-select: none; }
.scribe-pdf-viewer .scribe-library-card:not(.folder)::before { content: ''; position: absolute; left: 0; top: 0; width: 100%; aspect-ratio: 3 / 4; z-index: 1; background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); outline: 1.5px dashed var(--scribe-accent); outline-offset: -7.5px; border-radius: 2px; opacity: 0; pointer-events: none; }
.scribe-pdf-viewer .scribe-library-card.dragging::before { opacity: 1; transition: opacity 140ms ease; }
@media (prefers-reduced-motion: reduce) { .scribe-pdf-viewer .scribe-library-card.dragging::before, .scribe-pdf-viewer .scribe-library-card.folder.dragging .scribe-library-fold::after { transition: none; } }
.scribe-pdf-viewer .scribe-library-row.dragging { opacity: .3; }
/* A drag's stage holds its ghost and return flight; a clip-path set at release keeps the flight under the bars. */
.scribe-library-stage { position: fixed; inset: 0; z-index: 9999; pointer-events: none; }
/* Script sets --fly-x, --fly-y, --fly-scale and --ms at release; the flight eases from whatever transform the ghost holds, so a release mid-lift or mid-shrink carries on from there. */
.scribe-library-ghost { position: fixed; z-index: 9999; pointer-events: none; font-size: 14px; color: var(--scribe-ink); --ms: 140ms; --fly-x: 0px; --fly-y: 0px; transition: transform var(--ms) ease, opacity var(--ms) ease; }
/* The chip's gather drives its transform per frame, which a transition would smear; its flight home from an unmounted row eases again. */
.scribe-library-ghost.chip { transition: none; }
.scribe-library-ghost.flying { transition: transform var(--ms) ease, opacity var(--ms) ease; }
.scribe-library-ghost.chip.flying { transform: translate(var(--fly-x), var(--fly-y)); }
/* The fold ghost's box is the fold's own, so one transform about its center carries the lift, the shrink over a target and the flight. */
.scribe-library-ghost.fold { aspect-ratio: 150 / 68; transform-origin: 50% 50%; --lift: 1; --ghost-scale: 1; transform: translate(var(--fly-x), var(--fly-y)) scale(calc(var(--ghost-scale) * var(--lift))); }
.scribe-library-ghost.fold.lifted { --lift: 1.03; }
.scribe-library-ghost.fold.mini { width: 40px; aspect-ratio: 40 / 32; }
.scribe-library-ghost.fold.small { --ghost-scale: .7; }
.scribe-library-ghost.fold.flying { --lift: 1; --ghost-scale: var(--fly-scale, 1); }
.scribe-library-ghost.fold.flying.fade { --ghost-scale: .55; opacity: 0; }
.scribe-library-ghost.fan { transform: scale(var(--ghost-scale, 1)); }
.scribe-library-ghost.fan.small { --ghost-scale: .45; }
.scribe-library-ghost.fan.foreign { --ghost-scale: 1.25; }
.scribe-library-ghost .fold-ghost { position: absolute; inset: 0; display: block; z-index: 3; }
/* Carried folders stack behind the pressed one, stepped by shares of the fold so the step scales with it. */
.scribe-library-ghost .fold-ghost.back1 { transform: translate(4%, 9%); z-index: 2; opacity: .9; }
.scribe-library-ghost .fold-ghost.back2 { transform: translate(8%, 18%); z-index: 1; opacity: .9; }
/* Four classes, to outrank the resting fold's fixed and mini sizes below. */
.scribe-library-ghost.fold .fold-ghost > .scribe-library-fold { width: 100%; height: 100%; filter: drop-shadow(0 10px 18px rgba(0, 0, 0, .38)); }
.scribe-library-ghost .fold-label { position: absolute; top: calc(100% + 8px); left: 50%; transform: translateX(-50%); width: max-content; max-width: 190px; padding: 2px 8px; border-radius: 5px; background: var(--scribe-surface); color: var(--scribe-ink); font-size: 12.5px; font-weight: 600; line-height: 18px; box-shadow: 0 1px 2px rgba(20, 30, 60, .14), 0 3px 10px rgba(20, 30, 60, .18); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; z-index: 5; }
.scribe-library-ghost.chip { display: inline-flex; align-items: center; gap: 10px; min-height: 40px; max-width: 260px; padding: 2px 12px 2px 3px; box-sizing: border-box; background: var(--scribe-surface); border: 1px solid var(--scribe-line-strong); border-radius: 7px; box-shadow: 0 6px 18px rgba(20, 30, 60, .22); white-space: nowrap; }
.scribe-library-ghost.chip[data-theme="dark"] { box-shadow: 0 6px 18px rgba(0, 0, 0, .55); }
.scribe-library-ghost.chip img.pg { width: 26px; height: 34px; box-sizing: border-box; object-fit: cover; object-position: top; border: 1px solid var(--scribe-line); border-radius: 2px; background: #fff; flex: none; }
.scribe-library-ghost.chip.nopage { padding-left: 12px; }
.scribe-library-ghost.chip .col { position: relative; top: 0; display: flex; flex-direction: column; min-width: 0; }
.scribe-library-ghost.chip .n { font-size: 13px; font-weight: 600; line-height: 18px; overflow: hidden; text-overflow: ellipsis; }
.scribe-library-ghost.chip .dest { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 120ms ease; font-size: 12px; font-weight: 500; line-height: 16px; color: var(--scribe-accent); }
.scribe-library-ghost.chip .dest > span { min-height: 0; overflow: hidden; text-overflow: ellipsis; }
.scribe-library-ghost.chip.has-dest .dest { grid-template-rows: 1fr; }
@media (prefers-reduced-motion: reduce) { .scribe-library-ghost, .scribe-library-ghost.flying, .scribe-library-ghost.chip .dest { transition: none; } .scribe-library-ghost.fold.lifted { --lift: 1; } }
.scribe-pdf-viewer .scribe-library-insert-line { position: absolute; width: 3px; border-radius: 2px; background: var(--scribe-accent); z-index: 5; pointer-events: none; }
.scribe-pdf-viewer .scribe-library-marquee { position: absolute; z-index: 5; pointer-events: none; box-sizing: border-box; background: color-mix(in srgb, var(--scribe-accent) 20%, transparent); border: 1px solid var(--scribe-accent); }
/* The :where() guard costs no specificity, so suppressing hover mid-drag cannot outrank the selected and drop rules below. */
.scribe-pdf-viewer .scribe-library-card:hover:where(.scribe-library-surface:not(.card-drag) *), .scribe-pdf-viewer .scribe-library-card:focus-visible { border-color: var(--scribe-accent); outline: none; }
.scribe-pdf-viewer .scribe-library-card.selected { border-color: var(--scribe-accent); box-shadow: 0 0 0 1px var(--scribe-accent); background: color-mix(in srgb, var(--scribe-accent) 7%, var(--scribe-surface)); }
.scribe-pdf-viewer .scribe-library-card.showing:not(.selected) { background: color-mix(in srgb, var(--scribe-ink) 7%, var(--scribe-surface)); border-color: color-mix(in srgb, var(--scribe-ink) 38%, transparent); }
.scribe-pdf-viewer .scribe-library-card.showing:not(.selected):hover:where(.scribe-library-surface:not(.card-drag) *), .scribe-pdf-viewer .scribe-library-card.showing:not(.selected):focus-visible, .scribe-pdf-viewer .scribe-library-card.showing:not(.selected).context { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-card.context { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-card .thumb { width: 100%; aspect-ratio: 3 / 4; object-fit: contain; background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); display: block; }
.scribe-pdf-viewer .scribe-library-card .body { padding: 8px 10px; }
.scribe-pdf-viewer .scribe-library-card .title { font-weight: 600; font-size: 13px; line-height: 1.3; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
/* The facts wrap and the one-line height hides the wrapped ones, so a fact the line has no room for leaves it whole instead of ending it in a cut-off word. */
.scribe-pdf-viewer .scribe-library-card .meta { font-size: 12px; opacity: 0.65; margin-top: 3px; display: flex; flex-wrap: wrap; align-items: center; align-content: flex-start; height: 1lh; white-space: nowrap; overflow: hidden; }
.scribe-pdf-viewer .scribe-library-card .meta > .fact { flex: none; }
.scribe-pdf-viewer .scribe-library-card .meta > .fact:first-child { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.scribe-pdf-viewer .scribe-library-card .meta > .fact > .sep { white-space: pre; }
/* Without vertical padding the pill is one line tall in any font, so the line's fixed height never clips it. */
.scribe-pdf-viewer .scribe-library-card .meta .scribe-library-badge { padding-top: 0; padding-bottom: 0; }
.scribe-pdf-viewer .scribe-library-badge { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 8px; background: color-mix(in srgb, var(--scribe-ink) 12%, transparent); color: var(--scribe-ink); white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-badge.warn { background: #c77d0a; color: #fff; }
.scribe-pdf-viewer .scribe-library-badge.error { background: #b3372f; color: #fff; }
.scribe-pdf-viewer .scribe-library-retry { border: none; background: none; padding: 0; font: inherit; font-weight: 600; color: var(--scribe-accent); cursor: pointer; -webkit-user-select: none; user-select: none; }
.scribe-pdf-viewer .scribe-library-card .status { position: absolute; left: 0; right: 0; top: 0; aspect-ratio: 3 / 4; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 4px; padding-bottom: 6.667%; box-sizing: border-box; pointer-events: none; opacity: 0; transition: opacity .12s ease; }
.scribe-pdf-viewer .scribe-library-card .status.on { opacity: 1; }
.scribe-pdf-viewer .scribe-library-card .status > * { pointer-events: auto; }
.scribe-pdf-viewer .scribe-library-card .status .scribe-library-badge { background: color-mix(in srgb, var(--scribe-ink) 10%, var(--scribe-surface)); box-shadow: 0 1px 3px rgba(0, 0, 0, .25); }
.scribe-pdf-viewer .scribe-library-card .status .scribe-library-badge.warn { background: #c77d0a; }
.scribe-pdf-viewer .scribe-library-card .status .scribe-library-badge.error { background: #b3372f; }
.scribe-pdf-viewer .scribe-library-retry:hover { text-decoration: underline; }
.scribe-pdf-viewer .scribe-library-retry:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: 1px; border-radius: 3px; }
/* The searchability ring: a 16-unit drawing whose backing disc sits just inside its outer stroke, so no rim shows past the stroke. */
.scribe-pdf-viewer .scribe-library-ring { --ring-ink: #3c4554; --ring-wait: #9dbbf0; --ring-run: #c9daf7; --ring-ok: #267a4a; position: absolute; z-index: 2; box-sizing: border-box; width: 20px; height: 20px; margin: 0; padding: 0; border: 0; border-radius: 50%; background: none; cursor: pointer; filter: drop-shadow(0 1px 2px rgba(20, 30, 60, .16)); }
.scribe-pdf-viewer[data-theme="dark"] .scribe-library-ring { --ring-ink: #b8c2d1; --ring-wait: color-mix(in srgb, var(--scribe-accent) 48%, var(--scribe-surface)); --ring-run: color-mix(in srgb, var(--scribe-accent) 28%, var(--scribe-surface)); --ring-ok: var(--scribe-diff-added); filter: drop-shadow(0 1px 2px rgba(0, 0, 0, .5)); }
.scribe-pdf-viewer .scribe-library-ring > svg { display: block; width: 100%; height: 100%; overflow: visible; pointer-events: none; transition: width .12s ease, height .12s ease, margin .12s ease; }
.scribe-pdf-viewer .scribe-library-ring circle, .scribe-pdf-viewer .scribe-library-ring path { fill: none; }
.scribe-pdf-viewer .scribe-library-ring .bk { fill: var(--scribe-surface); }
.scribe-pdf-viewer .scribe-library-ring:not(.done):not(.closing):hover > svg { width: 107%; height: 107%; margin: -3.5%; }
.scribe-pdf-viewer .scribe-library-ring:not(.done):not(.closing):active > svg { width: 94%; height: 94%; margin: 3%; }
.scribe-pdf-viewer .scribe-library-ring:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: 1px; }
.scribe-pdf-viewer .scribe-library-ring.unsearchable .rg { stroke: var(--ring-ink); stroke-width: 1.55; }
.scribe-pdf-viewer .scribe-library-ring.unsearchable .dot { fill: var(--ring-ink); }
.scribe-pdf-viewer .scribe-library-ring.unsearchable:hover .rg { stroke: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-ring.unsearchable:hover .dot { fill: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-ring.failed .rg { stroke: var(--scribe-danger); stroke-width: 1.5; }
.scribe-pdf-viewer .scribe-library-ring.failed .stem { stroke: var(--scribe-danger); stroke-width: 1.5; stroke-linecap: round; }
.scribe-pdf-viewer .scribe-library-ring.failed .pt { fill: var(--scribe-danger); }
.scribe-pdf-viewer .scribe-library-ring.queued .rg { stroke: var(--ring-wait); stroke-width: 1.55; }
.scribe-pdf-viewer .scribe-library-ring .hands { stroke: var(--scribe-accent); stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
.scribe-pdf-viewer .scribe-library-ring .stop { fill: var(--scribe-accent); display: none; }
.scribe-pdf-viewer .scribe-library-ring.queued:hover .hands, .scribe-pdf-viewer .scribe-library-ring.active:not(.closing):hover .dot { display: none; }
.scribe-pdf-viewer .scribe-library-ring.queued:hover .stop, .scribe-pdf-viewer .scribe-library-ring.active:not(.closing):hover .stop { display: inline; }
.scribe-pdf-viewer .scribe-library-ring.active .trk { stroke: var(--ring-run); stroke-width: 1.75; }
/* The active arc fills from 12 o'clock across dash 6 to 86; its round caps add 4.71, so the ring reads as open until the close takes it to 100. */
.scribe-pdf-viewer .scribe-library-ring.active .arc { stroke: var(--scribe-accent); stroke-width: 1.85; stroke-linecap: round; stroke-dashoffset: 25; }
.scribe-pdf-viewer .scribe-library-ring.active .dot { fill: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-ring.done, .scribe-pdf-viewer .scribe-library-ring.closing { cursor: default; }
.scribe-pdf-viewer .scribe-library-ring.closing > svg { transform-origin: 50% 50%; }
.scribe-pdf-viewer .scribe-library-ring.done .rg { stroke: var(--ring-ok); stroke-width: 1.5; }
.scribe-pdf-viewer .scribe-library-ring .chk { stroke: var(--ring-ok); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 10; }
@media (prefers-reduced-motion: reduce) { .scribe-pdf-viewer .scribe-library-ring > svg { transition: none; } }
.scribe-pdf-viewer .scribe-library-card > .scribe-library-ring { top: 6px; right: 6px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-card > .scribe-library-ring { top: 4px; right: 4px; width: 18px; height: 18px; }
/* The inset is 5px of the native 150x30 flap as shares, so it shrinks with the fold in a narrow column. */
.scribe-pdf-viewer .scribe-library-fold > .front > .scribe-library-ring { right: 3.3333%; bottom: 16.6667%; width: 18px; height: 18px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-fold > .front > .scribe-library-ring { width: 16px; height: 16px; }
.scribe-pdf-viewer .scribe-library-row.cf .nm .th { position: relative; display: flex; flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-row.cf .nm .th > .scribe-library-ring { right: -4px; bottom: -3px; width: 16px; height: 16px; }
.scribe-pdf-viewer .scribe-library-fold.mini > .scribe-library-ring { right: -1px; bottom: -1px; width: 15px; height: 15px; z-index: 11; }
/* The row's cells clip their overflow, so the name cell takes the row's full height to show a ring that hangs past its thumbnail. */
.scribe-pdf-viewer .scribe-library-row.cf .nm { align-self: stretch; }
.scribe-pdf-viewer .scribe-library-row:not(.cf) .nm > .scribe-library-ring { position: static; flex: none; margin-left: auto; width: 16px; height: 16px; filter: none; }
.scribe-pdf-viewer .scribe-library-row.folder:not(.cf) .nm > .scribe-library-ring { width: 15px; height: 15px; }
/* The backlog strip: the first thing in the list, flush with its edges, which scrolls away with it. */
.scribe-pdf-viewer .scribe-library-backlog { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 12px; margin: -16px -18px 16px; padding: 8px 18px; background: var(--scribe-sunken); border-bottom: 1px solid var(--scribe-line); font-size: 13px; line-height: 20px; color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-body.grid-mode > .scribe-library-backlog { margin: -10px -10px 10px; padding: 8px 10px; }
.scribe-pdf-viewer .scribe-library-rlist > .scribe-library-backlog { margin: 0; padding: 8px 18px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-rlist > .scribe-library-backlog { padding: 8px 10px; }
.scribe-pdf-viewer .scribe-library-backlog > .acts { display: inline-flex; flex: none; gap: 14px; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-backlog button { border: none; background: none; padding: 0; font: inherit; font-weight: 600; color: var(--scribe-accent); cursor: pointer; -webkit-user-select: none; user-select: none; }
.scribe-pdf-viewer .scribe-library-backlog button.no { font-weight: 500; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-backlog button:hover { text-decoration: underline; }
.scribe-pdf-viewer .scribe-library-backlog button:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: 1px; border-radius: 3px; }
/* The strip's sentence selects as text, as the search summary's does; the coarse state keeps the touch policy. */
.scribe-pdf-viewer:not(.scribe-coarse) .scribe-library-backlog { -webkit-user-select: text; user-select: text; }
/* The list host scrolls in place of the body, so the stable gutter moves to it: its width then holds whether or not the folder scrolls. */
.scribe-pdf-viewer .scribe-library-body.list-mode { padding: 0; scrollbar-gutter: auto; }
.scribe-pdf-viewer .scribe-library-lhead { position: sticky; top: 0; z-index: 2; display: grid; grid-template-columns: var(--scribe-library-cols, minmax(240px, 1fr) 70px 80px 110px 110px 120px); min-width: min-content; align-items: stretch; height: 30px; padding: 0 0 0 8px; border-bottom: 1px solid var(--scribe-line); background: var(--scribe-surface); color: var(--scribe-ink-2); font-size: 12px; font-weight: 600; user-select: none; }
.scribe-pdf-viewer .scribe-library-lhead.cols-cf { grid-template-columns: var(--scribe-library-cols, minmax(260px, 1fr) 90px 80px 130px 130px); }
.scribe-pdf-viewer .scribe-library-lhead > * { position: relative; display: flex; align-items: center; gap: 4px; min-width: 0; padding: 0 6px; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-lhead > :first-child, .scribe-pdf-viewer .scribe-library-row > :first-child { padding: 0 10px; }
.scribe-pdf-viewer .scribe-library-lhead > [data-sort-key] { cursor: pointer; }
.scribe-pdf-viewer .scribe-library-lhead > [data-sort-key]:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-lhead > [data-sort-key]:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-lhead .lbl { overflow: hidden; text-overflow: ellipsis; }
.scribe-pdf-viewer .scribe-library-lhead .ar { font-size: 10px; flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-lhead > .on { color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-hres { position: absolute; top: 0; right: -4px; width: 9px; height: 100%; z-index: 3; cursor: col-resize; touch-action: none; }
.scribe-pdf-viewer .scribe-library-hres::before { content: ''; position: absolute; left: 4px; top: 0; bottom: 0; width: 1px; background: var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-hres:hover::before, .scribe-pdf-viewer .scribe-library-hres.drag::before { left: 3px; width: 3px; background: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-hres:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -1px; }
.scribe-pdf-viewer .scribe-library-cols-drag { user-select: none; }
.scribe-pdf-viewer .scribe-library-cols-drag * { cursor: col-resize !important; }
.scribe-pdf-viewer.scribe-coarse .scribe-library-hres { display: none; }
/* The scroll margin is the sticky column header's height, so a row scrolled into view is not hidden behind it. */
.scribe-pdf-viewer .scribe-library-row { display: grid; grid-template-columns: var(--scribe-library-cols, minmax(240px, 1fr) 70px 80px 110px 110px 120px); min-width: min-content; align-items: center; height: 34px; padding: 0 0 0 8px; cursor: pointer; border-bottom: 1px solid color-mix(in srgb, var(--scribe-line) 55%, transparent); font-size: 13px; user-select: none; touch-action: pan-y; scroll-margin-top: 31px; }
.scribe-pdf-viewer .scribe-library-row > * { min-width: 0; padding: 0 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-row:hover:where(.scribe-library-surface:not(.card-drag) *) { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-row.selected { background: var(--scribe-active); box-shadow: inset 2px 0 0 var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-row.showing:not(.selected) { background: var(--scribe-plate); }
.scribe-pdf-viewer .scribe-library-row.showing:not(.selected):hover:where(.scribe-library-surface:not(.card-drag) *) { background: color-mix(in srgb, var(--scribe-ink) 13%, transparent); }
.scribe-pdf-viewer .scribe-library-row.context { outline: 1px solid var(--scribe-accent); outline-offset: -1px; }
.scribe-pdf-viewer .scribe-library-row:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-lgroup { height: 32px; box-sizing: border-box; display: flex; align-items: flex-end; padding: 0 18px 6px; border-bottom: 1px solid color-mix(in srgb, var(--scribe-line) 55%, transparent); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: color-mix(in srgb, var(--scribe-ink) 60%, transparent); user-select: none; }
.scribe-pdf-viewer .scribe-library-row .nm { display: flex; align-items: center; gap: 10px; min-width: 0; }
.scribe-pdf-viewer .scribe-library-row .nm .t { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.scribe-pdf-viewer .scribe-library-row .nm .t.snug { overflow: visible; text-overflow: clip; }
.scribe-pdf-viewer .scribe-library-row.cf { grid-template-columns: var(--scribe-library-cols, minmax(260px, 1fr) 90px 80px 130px 130px); height: 64px; }
.scribe-pdf-viewer .scribe-library-row.cf .nm { gap: 12px; }
.scribe-pdf-viewer .scribe-library-row.cf .nm img { width: 40px; height: 52px; object-fit: cover; object-position: top; border: 1px solid var(--scribe-line); border-radius: 3px; background: #fff; flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-row .nm .tt { min-width: 0; }
/* The title is inline by default, and only a block can end in an ellipsis. */
.scribe-pdf-viewer .scribe-library-row .nm .tt > .t { display: block; }
.scribe-pdf-viewer .scribe-library-row.cf .nm .t { font-weight: 600; }
.scribe-pdf-viewer .scribe-library-row.cf .nm .m2 { font-size: 12px; color: var(--scribe-ink-3); margin-top: 2px; display: flex; gap: 6px; align-items: center; }
.scribe-pdf-viewer .scribe-library-row .num { font-variant-numeric: tabular-nums; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-row .dt { font-variant-numeric: tabular-nums; color: var(--scribe-ink-2); font-size: 12.5px; }
.scribe-pdf-viewer .scribe-library-row .none { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-empty { text-align: center; opacity: 0.7; padding: 60px 20px; }
.scribe-pdf-viewer .scribe-library-empty.miss { opacity: 1; padding: 48px 8px 0; display: grid; justify-items: center; gap: 12px; }
.scribe-pdf-viewer .scribe-library-empty.miss > .t { opacity: 0.7; }
.scribe-pdf-viewer .scribe-library-empty.miss > .hint { font-size: 13px; line-height: 20px; color: var(--scribe-ink-2); max-width: 210px; }
.scribe-pdf-viewer .scribe-library-empty kbd { font-family: inherit; display: inline-block; border: 1px solid var(--scribe-line-strong); border-bottom-width: 2px; border-radius: 4px; padding: 0 4px; margin: 0 1px; font-size: 10.5px; line-height: 12px; vertical-align: 1px; color: var(--scribe-ink-2); background: var(--scribe-surface); }
.scribe-pdf-viewer .scribe-library-card-wall { max-width: 520px; margin: 60px auto; text-align: center; border: 1px solid color-mix(in srgb, var(--scribe-ink) 14%, transparent); border-radius: 10px; background: var(--scribe-surface); padding: 36px 32px; -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-card-wall h3 { margin: 0 0 10px; font-size: 17px; }
.scribe-pdf-viewer .scribe-library-card-wall p { margin: 0 0 20px; opacity: 0.75; line-height: 1.5; }
.scribe-pdf-viewer .scribe-library-doors { display: flex; flex-wrap: wrap; gap: 24px; justify-content: center; align-items: stretch; padding: 40px 22px 0; -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-door { width: 370px; max-width: 100%; box-sizing: border-box; border: 1px solid color-mix(in srgb, var(--scribe-ink) 14%, transparent); border-radius: 10px; background: var(--scribe-surface); padding: 30px 28px 26px; display: flex; flex-direction: column; align-items: center; text-align: center; }
.scribe-pdf-viewer .scribe-library-door .ic { width: 38px; height: 38px; color: var(--scribe-ink-3); margin-bottom: 14px; }
.scribe-pdf-viewer .scribe-library-door .ic svg { width: 100%; height: 100%; display: block; }
.scribe-pdf-viewer .scribe-library-door h3 { margin: 0 0 8px; font-size: 17px; font-weight: 700; }
.scribe-pdf-viewer .scribe-library-door p { margin: 0 0 18px; opacity: 0.75; line-height: 1.5; }
.scribe-pdf-viewer .scribe-library-door .grow { flex: 1; }
.scribe-pdf-viewer .scribe-library-door .hint { font-size: 12.5px; color: var(--scribe-ink-3); margin-top: 10px; }
.scribe-pdf-viewer .scribe-library-btn .bi { display: inline-block; width: 15px; height: 15px; vertical-align: -3px; margin-right: 7px; }
.scribe-pdf-viewer .scribe-library-recent { width: 100%; text-align: left; margin: 0 0 16px; border-top: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-recent .h { font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--scribe-ink-3); margin: 12px 0 4px; }
.scribe-pdf-viewer .scribe-library-recent .r { display: flex; align-items: center; gap: 9px; width: calc(100% + 12px); margin: 0 -6px; padding: 5px 6px; border-radius: 6px; color: var(--scribe-ink); font-size: 13px; text-align: left; cursor: pointer; box-sizing: border-box; }
.scribe-pdf-viewer .scribe-library-recent .r:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-recent .r:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-recent .x { flex: none; width: 18px; height: 18px; margin: -2px 0; border: none; border-radius: 4px; padding: 0; background: none; color: var(--scribe-ink-3); font: inherit; font-size: 15px; line-height: 1; cursor: pointer; visibility: hidden; }
.scribe-pdf-viewer .scribe-library-recent .r:hover .x, .scribe-pdf-viewer .scribe-library-recent .r:focus-within .x, .scribe-pdf-viewer.scribe-coarse .scribe-library-recent .x { visibility: visible; }
.scribe-pdf-viewer .scribe-library-recent .x:hover { background: var(--scribe-plate); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-recent .x:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -1px; }
.scribe-pdf-viewer .scribe-library-recent .r.leaving, .scribe-pdf-viewer .scribe-library-recent.leaving { overflow: hidden; pointer-events: none; opacity: 0; transition: opacity .12s ease; box-sizing: border-box; }
.scribe-pdf-viewer .scribe-library-recent .r.leaving.closing { height: 0 !important; padding-top: 0 !important; padding-bottom: 0 !important; transition: height .16s ease, padding .16s ease; }
.scribe-pdf-viewer .scribe-library-sheet .scribe-library-recent.leaving.closing { height: 0 !important; margin-top: 0 !important; border-top-width: 0 !important; transition: height .16s ease, margin-top .16s ease, border-top-width .16s ease; }
@media (prefers-reduced-motion: reduce) { .scribe-pdf-viewer .scribe-library-recent .r.leaving, .scribe-pdf-viewer .scribe-library-recent .r.leaving.closing, .scribe-pdf-viewer .scribe-library-recent.leaving, .scribe-pdf-viewer .scribe-library-sheet .scribe-library-recent.leaving.closing { transition: none; } }
.scribe-pdf-viewer .scribe-library-recent .fi { width: 16px; height: 16px; flex: none; display: inline-flex; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-recent .n { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-recent .p { color: var(--scribe-ink-3); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-left: auto; flex: none; max-width: 55%; }
/* A stable gutter is reserved even under overflow: hidden. */
.scribe-pdf-viewer .scribe-library-body.results-mode { padding: 0; scrollbar-gutter: auto; }
/* Columns the layout dropped to keep the name readable.
   Their tracks are gone, so the cells have to go with them. */
.scribe-pdf-viewer .scribe-library-cols-drop-1 .scribe-library-lhead > :nth-child(2), .scribe-pdf-viewer .scribe-library-cols-drop-1 .scribe-library-row > :nth-child(2) { display: none; }
.scribe-pdf-viewer .scribe-library-cols-drop-2 .scribe-library-lhead > :nth-child(3), .scribe-pdf-viewer .scribe-library-cols-drop-2 .scribe-library-row > :nth-child(3) { display: none; }
.scribe-pdf-viewer .scribe-library-cols-drop-3 .scribe-library-lhead > :nth-child(4), .scribe-pdf-viewer .scribe-library-cols-drop-3 .scribe-library-row > :nth-child(4) { display: none; }
.scribe-pdf-viewer .scribe-library-cols-drop-4 .scribe-library-lhead > :nth-child(5), .scribe-pdf-viewer .scribe-library-cols-drop-4 .scribe-library-row > :nth-child(5) { display: none; }
.scribe-pdf-viewer .scribe-library-cols-drop-5 .scribe-library-lhead > :nth-child(6), .scribe-pdf-viewer .scribe-library-cols-drop-5 .scribe-library-row > :nth-child(6) { display: none; }
.scribe-pdf-viewer .scribe-library-rlist { width: 100%; height: 100%; box-sizing: border-box; overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable; background: var(--scribe-surface); outline: none; }
.scribe-pdf-viewer .scribe-library-rlist::-webkit-scrollbar { width: 6px; }
.scribe-pdf-viewer .scribe-library-rwrap { outline: none; }
.scribe-pdf-viewer .scribe-library-rdoc { padding: 9px 12px 3px 16px; font-size: 13px; font-weight: 600; -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-rdoc .m { font-weight: 400; color: var(--scribe-ink-3); font-size: 12px; overflow-wrap: anywhere; cursor: text; }
.scribe-pdf-viewer .scribe-library-rdoc .t { overflow-wrap: anywhere; cursor: text; }
.scribe-pdf-viewer .scribe-library-hit.context { outline: 1px solid var(--scribe-accent); outline-offset: -1px; }
.scribe-pdf-viewer .scribe-library-rdoc.context { outline: 1px solid var(--scribe-accent); outline-offset: -1px; }
.scribe-pdf-viewer .scribe-library-hit { display: flex; gap: 10px; padding: 6px 12px 6px 16px; cursor: pointer; align-items: flex-start; }
.scribe-pdf-viewer .scribe-library-hit:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-hit.on { background: var(--scribe-active); box-shadow: inset 2px 0 0 var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-rwrap:focus-visible .scribe-library-hit.on { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-hit .phs { display: flex; align-items: flex-start; flex: none; width: 54px; height: 70px; }
.scribe-pdf-viewer .scribe-library-hit .ph { flex: none; position: relative; background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); box-shadow: var(--scribe-page-shadow); }
.scribe-pdf-viewer .scribe-library-hit .ph:not(:has(img)) { width: 54px; height: 70px; }
.scribe-pdf-viewer .scribe-library-hit .ph img { display: block; max-width: 54px; max-height: 70px; }
.scribe-pdf-viewer .scribe-library-hit .hm { flex: 1 1 0; min-width: 0; container-type: inline-size; }
.scribe-pdf-viewer .scribe-library-hit .ht { display: block; height: 16px; line-height: 16px; font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; }
.scribe-pdf-viewer .scribe-library-hit .ht .m { font-weight: 400; color: var(--scribe-ink-3); font-size: 12px; }
@container (max-width: 139px) { .scribe-pdf-viewer .scribe-library-hit .ht .m { display: none; } }
.scribe-pdf-viewer .scribe-library-hit .sn { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; overflow-wrap: anywhere; color: var(--scribe-ink-2); font-size: 13px; line-height: 18px; }
.scribe-pdf-viewer .scribe-library-hit .sn b { font-weight: 600; color: var(--scribe-ink); background: #4278f550; border-radius: 2px; padding: 0 1px; }
.scribe-pdf-viewer .scribe-library-rmore { display: block; border: none; background: none; padding: 4px 16px 6px 80px; font: inherit; font-size: 12.5px; color: var(--scribe-accent); cursor: pointer; }
.scribe-pdf-viewer .scribe-library-rmore:hover { text-decoration: underline; }
.scribe-pdf-viewer .scribe-mark { position: absolute; background: var(--scribe-match); mix-blend-mode: multiply; }
.scribe-pdf-viewer .scribe-mark.act { background: var(--scribe-match-active); }
/* The Finder-style bar */
.scribe-pdf-viewer .scribe-library-navs { display: inline-flex; align-items: center; gap: 2px; }
.scribe-pdf-viewer .scribe-library-title { margin-left: 2px; padding: 0 6px; height: 28px; align-items: center; min-width: 0; }
.scribe-pdf-viewer .scribe-library-title-name { font-size: 14px; font-weight: 600; color: var(--scribe-ink); white-space: nowrap; }
/* Details section */
.scribe-pdf-viewer .scribe-library-details { flex: 0 1 auto; display: flex; flex-direction: column; min-height: 28px; border-top: 1px solid var(--scribe-line); background: var(--scribe-canvas); }
.scribe-pdf-viewer .scribe-library-details[hidden], .scribe-pdf-viewer .scribe-library-details [hidden] { display: none; }
.scribe-pdf-viewer .scribe-library-details .who, .scribe-pdf-viewer .scribe-library-details .label, .scribe-pdf-viewer .scribe-library-details .value { -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-details .who { cursor: text; }
.scribe-pdf-viewer .scribe-library-surface:has(> .scribe-library-details.open) > .scribe-library-body { min-height: 84px; }
.scribe-pdf-viewer .scribe-library-details-head { flex: none; display: flex; align-items: center; height: 28px; padding: 0 6px 0 4px; }
.scribe-pdf-viewer .scribe-library-details-toggle { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 7px 0 4px; border: none; border-radius: 5px; background: none; cursor: pointer; font: inherit; font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-details-toggle:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-details-toggle:focus-visible, .scribe-pdf-viewer .scribe-library-details .value:focus-visible, .scribe-pdf-viewer .scribe-library-details .open:focus-visible, .scribe-pdf-viewer .scribe-library-details .remove:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-details-toggle svg { transition: transform 180ms ease; }
.scribe-pdf-viewer .scribe-library-details-toggle[aria-expanded="false"] svg { transform: rotate(-90deg); }
.scribe-pdf-viewer .scribe-library-details-body { flex: 0 1 auto; height: 268px; min-height: 0; overflow-y: auto; overflow-x: hidden; box-sizing: border-box; padding: 8px 8px 10px; border-top: 1px solid var(--scribe-line); background: var(--scribe-surface); font-size: 13px; color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-details.landing .scribe-library-details-body { height: 196px; padding: 8px 14px 10px; }
.scribe-pdf-viewer .scribe-library-details:not(.open) .scribe-library-details-body { height: 0; padding-top: 0; padding-bottom: 0; border-top-width: 0; overflow: hidden; visibility: hidden; }
/* Scoped to .folding so switching between landing and column does not animate height. */
.scribe-pdf-viewer .scribe-library-details.folding .scribe-library-details-body { transition: height 180ms ease, padding 180ms ease, border-top-width 180ms ease, visibility 0s; }
.scribe-pdf-viewer .scribe-library-details.folding:not(.open) .scribe-library-details-body { transition: height 180ms ease, padding 180ms ease, border-top-width 180ms ease, visibility 0s 180ms; }
@media (prefers-reduced-motion: reduce) { .scribe-pdf-viewer .scribe-library-details-body, .scribe-pdf-viewer .scribe-library-details-toggle svg { transition: none; } }
.scribe-pdf-viewer .scribe-library-details-body::-webkit-scrollbar { width: 6px; }
.scribe-pdf-viewer .scribe-library-details .none { padding: 22px 8px; color: var(--scribe-ink-3); text-align: center; }
.scribe-pdf-viewer .scribe-library-details .who { padding: 0 6px 8px; margin-bottom: 2px; border-bottom: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-details .who .n { font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
.scribe-pdf-viewer .scribe-library-details .who .m { margin-top: 2px; font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-details .form { display: flex; flex-direction: column; }
.scribe-pdf-viewer .scribe-library-details.landing .form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 28px; max-width: 860px; }
.scribe-pdf-viewer .scribe-library-details .field { padding-top: 7px; min-width: 0; }
.scribe-pdf-viewer .scribe-library-details .label { padding: 0 6px; font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-details .line { display: flex; align-items: flex-start; gap: 2px; }
/* The editor takes the value's place, so both must wrap text in the same box.
   Each has a border, because zoom rounds a border to whole device pixels but not padding. */
.scribe-pdf-viewer .scribe-library-details .value, .scribe-pdf-viewer .scribe-library-details .input { box-sizing: border-box; min-height: 26px; padding: 3px 5px; border: 1px solid transparent; border-radius: 5px; font: inherit; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.scribe-pdf-viewer .scribe-library-details .value { flex: 1 1 auto; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; min-width: 0; margin-top: 1px; }
.scribe-pdf-viewer .scribe-library-details .value[role="button"] { cursor: text; }
.scribe-pdf-viewer .scribe-library-details .value[role="button"]:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-details .value.empty, .scribe-pdf-viewer .scribe-library-details .mixed { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-details .field.names .value { flex-direction: column; align-items: flex-start; gap: 0; }
.scribe-pdf-viewer .scribe-library-details .token { display: inline-flex; align-items: center; height: 18px; padding: 0 7px; box-sizing: border-box; border: 1px solid var(--scribe-line-strong); border-radius: 5px; background: var(--scribe-sunken); font-size: 12px; }
.scribe-pdf-viewer .scribe-library-details .open { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; margin-top: 2px; border-radius: 5px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-details .open:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-details .editor { flex: 1 1 auto; min-width: 0; margin-top: 1px; }
.scribe-pdf-viewer .scribe-library-details .input { display: block; width: 100%; border-color: var(--scribe-line-strong); outline: none; background: var(--scribe-sunken); color: var(--scribe-ink); caret-color: var(--scribe-accent); resize: none; overflow: hidden; field-sizing: content; }
.scribe-pdf-viewer .scribe-library-details .input:focus { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-details .input::placeholder { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-details .error { padding: 3px 6px 0; font-size: 12px; color: var(--scribe-danger); }
.scribe-pdf-viewer .scribe-library-details .check { display: flex; align-items: center; gap: 7px; min-height: 26px; padding: 0 6px; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-details .check input { flex: none; margin: 0; accent-color: var(--scribe-accent); }
/* Clears the column (z-index 30) and the sidebar (8) it hangs over. */
.scribe-pdf-viewer .scribe-library-details-list { position: absolute; z-index: 31; max-height: 164px; overflow-y: auto; ${MENU_PLATE_CSS} }
.scribe-pdf-viewer .scribe-library-details-list .row { display: flex; align-items: center; gap: 10px; padding: 4px 8px 4px 10px; border-radius: 4px; white-space: nowrap; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-details-list .row:hover, .scribe-pdf-viewer .scribe-library-details-list .row.hi { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-details-list .row .t { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.scribe-pdf-viewer .scribe-library-details-list .row .t b { font-weight: 600; }
.scribe-pdf-viewer .scribe-library-details-list .row svg { width: 14px; height: 14px; color: var(--scribe-accent); visibility: hidden; flex: none; }
.scribe-pdf-viewer .scribe-library-details-list .row.on svg { visibility: visible; }
.scribe-pdf-viewer .scribe-library-details-list .none { padding: 4px 10px; color: var(--scribe-ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* Field filters and groups */
.scribe-pdf-viewer .scribe-library-filter-line { flex: none; display: flex; align-items: center; gap: 2px; box-sizing: border-box; height: 22px; padding: 0 4px 0 6px; font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-filter-line[hidden] { display: none; }
.scribe-pdf-viewer .scribe-library-filter-main { display: inline-flex; align-items: center; gap: 5px; min-width: 0; height: 20px; padding: 0 5px 0 4px; border: none; border-radius: 5px; background: none; font: inherit; color: var(--scribe-ink); cursor: pointer; }
.scribe-pdf-viewer .scribe-library-filter-main:hover, .scribe-pdf-viewer .scribe-library-filter-main[aria-expanded="true"] { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-filter-main svg { flex: none; }
.scribe-pdf-viewer .scribe-library-filter-main svg:first-child { color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-filter-main .t { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.scribe-pdf-viewer .scribe-library-filter-line .n { margin-left: auto; padding: 0 2px 0 6px; color: var(--scribe-ink-3); font-variant-numeric: tabular-nums; }
.scribe-pdf-viewer .scribe-library-filter-clear { flex: none; width: 20px; height: 20px; padding: 4px; border: none; border-radius: 5px; background: none; color: var(--scribe-ink-2); cursor: pointer; }
.scribe-pdf-viewer .scribe-library-filter-clear svg { display: block; width: 12px; height: 12px; }
.scribe-pdf-viewer .scribe-library-filter-clear:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
/* The sub-search bar under the field: the All, Names and Contents tabs, and the reach control inside a subfolder. */
.scribe-pdf-viewer .scribe-library-subbar { flex: none; position: relative; display: flex; align-items: center; justify-content: space-between; gap: 4px; height: 26px; padding: 0 5px 0 6px; box-sizing: border-box; overflow: hidden; background: var(--scribe-sunken); border-bottom: 1px solid var(--scribe-line); font-size: 11.5px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-subbar[hidden] { display: none; }
.scribe-pdf-viewer .scribe-library-subbar.tight { padding: 0 4px; gap: 2px; font-size: 11px; }
.scribe-pdf-viewer .scribe-library-surface:not(.column) .scribe-library-subbar { justify-content: flex-start; gap: 10px; padding: 0 14px 0 16px; font-size: 12px; }
.scribe-pdf-viewer .scribe-library-subbar .tabs { flex: none; display: inline-flex; align-items: center; gap: 1.5px; }
.scribe-pdf-viewer .scribe-library-subbar.tight .tabs { gap: 1px; }
.scribe-pdf-viewer .scribe-library-subbar .tab, .scribe-pdf-viewer .scribe-library-reach { flex: none; display: inline-flex; align-items: center; gap: 3px; height: 20px; padding: 0 5px; border: none; border-radius: 5px; background: none; color: var(--scribe-ink-2); font: inherit; font-weight: 500; white-space: nowrap; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-subbar.tight .tab { padding: 0 3.5px; gap: 2.5px; }
.scribe-pdf-viewer .scribe-library-subbar .tab:hover, .scribe-pdf-viewer .scribe-library-reach:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-subbar .tab[aria-pressed="true"], .scribe-pdf-viewer .scribe-library-reach[aria-pressed="true"] { background: var(--scribe-active); color: var(--scribe-accent); font-weight: 600; }
.scribe-pdf-viewer .scribe-library-subbar .tab.zero { color: var(--scribe-ink-3); }
/* Each label, count, icon and reach word sits over hidden twins at the widest it can get, so an active tab, a new count or a flipped reach moves nothing beside it. */
.scribe-pdf-viewer .scribe-library-subbar .lbl, .scribe-pdf-viewer .scribe-library-subbar .cnt, .scribe-pdf-viewer .scribe-library-reach .ic, .scribe-pdf-viewer .scribe-library-reach .word { display: inline-grid; align-items: center; justify-items: start; }
.scribe-pdf-viewer .scribe-library-subbar .lbl, .scribe-pdf-viewer .scribe-library-reach .ic { justify-items: center; }
.scribe-pdf-viewer .scribe-library-subbar .lbl > span, .scribe-pdf-viewer .scribe-library-subbar .lbl::after, .scribe-pdf-viewer .scribe-library-subbar .cnt > *, .scribe-pdf-viewer .scribe-library-reach .ic > *, .scribe-pdf-viewer .scribe-library-reach .word > * { grid-area: 1 / 1; }
.scribe-pdf-viewer .scribe-library-subbar .lbl::after { content: attr(data-txt); font-weight: 600; height: 0; overflow: hidden; visibility: hidden; }
.scribe-pdf-viewer .scribe-library-subbar .cnt { color: var(--scribe-ink-3); font-weight: 400; font-variant-numeric: tabular-nums; }
.scribe-pdf-viewer .scribe-library-subbar .tab[aria-pressed="true"] .cnt { color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-subbar .cnt .pad, .scribe-pdf-viewer .scribe-library-reach .word .alt { height: 0; overflow: hidden; visibility: hidden; }
.scribe-pdf-viewer .scribe-library-reach .word .alt { font-weight: 600; }
.scribe-pdf-viewer .scribe-library-reach .ic .alt { visibility: hidden; }
.scribe-pdf-viewer .scribe-library-subbar.no-counts .cnt { display: none; }
.scribe-pdf-viewer .scribe-library-subbar kbd { font: inherit; font-size: 10px; line-height: 13px; padding: 0 3px; border-radius: 3px; border: 1px solid var(--scribe-line-strong); color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-reach-wrap { flex: none; display: inline-flex; align-items: center; }
.scribe-pdf-viewer .scribe-library-reach-wrap .keyline { flex: none; width: 1px; height: 14px; margin: 0 2px; background: var(--scribe-line-strong); }
.scribe-pdf-viewer .scribe-library-reach { gap: 3.5px; }
.scribe-pdf-viewer .scribe-library-reach .ic { width: 13px; height: 13px; }
.scribe-pdf-viewer .scribe-library-reach .ic svg { width: 13px; height: 13px; }
.scribe-pdf-viewer .scribe-library-reach-wrap.icon-only .word { display: none; }
.scribe-pdf-viewer .scribe-library-filter-line .scribe-library-reach-wrap { margin-left: 2px; }
.scribe-pdf-viewer .scribe-library-subbar .hair { position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; overflow: hidden; display: none; pointer-events: none; }
.scribe-pdf-viewer .scribe-library-subbar.busy .hair { display: block; }
.scribe-pdf-viewer .scribe-library-subbar .hair::after { content: ""; position: absolute; top: 0; left: -30%; width: 30%; height: 100%; background: var(--scribe-accent); animation: scribe-library-hair 900ms linear infinite; }
@keyframes scribe-library-hair { to { left: 100%; } }
@media (prefers-reduced-motion: reduce) { .scribe-pdf-viewer .scribe-library-subbar .hair::after { animation: none; left: 0; width: 100%; } }
/* The search list's file and folder rows, 34 px beside the page rows. */
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row { grid-template-columns: minmax(180px, 1fr) 170px; min-width: 0; padding: 0 12px 0 16px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-rwrap .scribe-library-row { grid-template-columns: 1fr; }
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row > :first-child { padding: 0; }
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row .where { font-size: 12px; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-rwrap .scribe-library-row .where { display: none; }
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row.on { background: var(--scribe-active); box-shadow: inset 2px 0 0 var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-rwrap:focus-visible .scribe-library-row.on { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row.other { cursor: default; }
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row.other .nm .t { font-weight: 400; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-rwrap .scribe-library-row .nm .t b, .scribe-pdf-viewer .scribe-library-rdoc .t b { font-weight: 700; color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-rdoc .path { display: block; font-weight: 400; font-size: 12px; color: var(--scribe-ink-3); margin-top: 1px; cursor: text; }
.scribe-pdf-viewer .scribe-library-rwrap > .scribe-library-empty.miss { padding: 48px 16px 0; }
.scribe-pdf-viewer .scribe-library-rwrap > .scribe-library-empty.miss > .t { opacity: 1; color: var(--scribe-ink-2); font-size: 13px; line-height: 20px; }
.scribe-pdf-viewer .scribe-library-filter-main:focus-visible, .scribe-pdf-viewer .scribe-library-filter-clear:focus-visible, .scribe-pdf-viewer .scribe-library-subbar .tab:focus-visible, .scribe-pdf-viewer .scribe-library-reach:focus-visible, .scribe-pdf-viewer .scribe-library-lgroup.group:focus-visible, .scribe-pdf-viewer .scribe-library-section-label.group:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-filter-menu { min-width: 236px; max-width: 280px; max-height: 372px; overflow-y: auto; }
.scribe-pdf-viewer .scribe-library-group-section { display: contents; }
.scribe-pdf-viewer .scribe-library-menu-item.plain { padding-left: 12px; }
.scribe-pdf-viewer .scribe-library-filter-menu .scribe-library-menu-item:not(.plain) { padding-left: 4px; gap: 4px; }
.scribe-pdf-viewer .scribe-library-menu-item .grow { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-menu-item .count, .scribe-pdf-viewer .scribe-library-menu-item .note { margin-left: auto; padding-left: 12px; color: var(--scribe-ink-3); font-variant-numeric: tabular-nums; }
.scribe-pdf-viewer .scribe-library-menu-item svg.next, .scribe-pdf-viewer .scribe-library-menu-item.back > svg { width: 12px; height: 12px; color: var(--scribe-ink-3); visibility: visible; }
.scribe-pdf-viewer .scribe-library-menu-item svg.next { margin-left: auto; transform: rotate(-90deg); }
.scribe-pdf-viewer .scribe-library-menu-item .count + svg.next { margin-left: 6px; }
.scribe-pdf-viewer .scribe-library-menu-item.back > svg { margin: 0 2px; transform: rotate(90deg); }
.scribe-pdf-viewer .scribe-library-menu-find { display: block; width: calc(100% - 12px); box-sizing: border-box; height: 26px; margin: 2px 6px 4px; padding: 0 8px; border: 1px solid var(--scribe-line-strong); border-radius: 5px; background: var(--scribe-sunken); color: var(--scribe-ink); font: inherit; font-size: 13px; text-align: left; outline: none; }
.scribe-pdf-viewer .scribe-library-menu-find:focus { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-menu-none { padding: 4px 12px; color: var(--scribe-ink-3); white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-lgroup.group, .scribe-pdf-viewer .scribe-library-section-label.group { cursor: pointer; }
.scribe-pdf-viewer .scribe-library-lgroup.group { padding-left: 6px; }
.scribe-pdf-viewer .scribe-library-section-label.group { display: flex; align-items: center; gap: 4px; }
.scribe-pdf-viewer .scribe-library-lgroup.group svg, .scribe-pdf-viewer .scribe-library-section-label.group svg { flex: none; width: 12px; height: 12px; margin-right: 2px; transition: transform 180ms ease; }
.scribe-pdf-viewer .scribe-library-lgroup.group[aria-expanded="false"] svg, .scribe-pdf-viewer .scribe-library-section-label.group[aria-expanded="false"] svg { transform: rotate(-90deg); }
.scribe-pdf-viewer .scribe-library-pathbar { display: flex; align-items: center; flex: none; box-sizing: border-box; height: 24px; padding: 0 10px; background: var(--scribe-surface); border-top: 1px solid var(--scribe-line); font-size: 12px; color: var(--scribe-ink-2); white-space: nowrap; overflow: hidden; position: relative; }
.scribe-pdf-viewer .scribe-library-pathitem { display: inline-flex; align-items: center; height: 20px; padding: 0 5px; border: none; border-radius: 4px; background: none; font: inherit; color: inherit; white-space: nowrap; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-pathitem:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-pathitem:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: -2px; }
.scribe-pdf-viewer .scribe-library-pathitem.cur { color: var(--scribe-ink); text-shadow: 0 0 0.4px currentColor; cursor: default; }
.scribe-pdf-viewer .scribe-library-pathitem.cur:hover { background: none; }
.scribe-pdf-viewer .scribe-library-pathitem.drop { background: color-mix(in srgb, var(--scribe-accent) 16%, var(--scribe-surface)); box-shadow: inset 0 0 0 1.5px var(--scribe-accent); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-pathbar .sep { color: var(--scribe-ink-3); padding: 0 3px; }
.scribe-pdf-viewer .scribe-library-card.folder .fstrip { display: flex; justify-content: center; align-items: center; min-height: 89px; box-sizing: border-box; padding: 11px 10px 10px; }
/* The fold's parts sit at shares of its 150x68 drawing (40x32 mini), so a size set by CSS scales them; the strokes stay 1px like the flap's border. */
.scribe-pdf-viewer .scribe-library-fold { position: relative; display: block; flex: none; width: 150px; height: 68px; --fold-back: color-mix(in srgb, var(--scribe-ink) 12%, var(--scribe-surface)); --fold-front: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-surface)); --fold-line: color-mix(in srgb, var(--scribe-ink) 22%, transparent); }
.scribe-pdf-viewer .scribe-library-fold.mini { width: 40px; height: 32px; }
.scribe-pdf-viewer .scribe-library-fold > svg { position: absolute; left: 0; top: 0; display: block; width: 100%; height: 100%; overflow: visible; }
.scribe-pdf-viewer .scribe-library-fold > svg path { fill: var(--fold-back); stroke: var(--fold-line); stroke-width: 1; vector-effect: non-scaling-stroke; }
.scribe-pdf-viewer .scribe-library-fold .paper { position: absolute; background: #fff; box-shadow: 0 0 0 1px var(--scribe-line-strong); overflow: hidden; isolation: isolate; transition: left 140ms ease, top 140ms ease, opacity 140ms ease, box-shadow 140ms ease; }
.scribe-pdf-viewer .scribe-library-fold .paper img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; transition: opacity 140ms ease, filter 140ms ease; }
.scribe-pdf-viewer .scribe-library-fold .paper::after { content: ''; position: absolute; inset: 0; box-sizing: border-box; pointer-events: none; opacity: 0; transition: opacity 140ms ease; }
/* Keep the folder flap above stacked and fading-out .paper elements. */
.scribe-pdf-viewer .scribe-library-fold .front { position: absolute; left: 0; right: 0; bottom: 0; height: 44.1176%; box-sizing: border-box; z-index: 10; background: var(--fold-front); border: 1px solid var(--fold-line); border-radius: 2px 2px 4px 4px; transform-origin: 50% 100%; transition: transform 160ms ease; }
.scribe-pdf-viewer .scribe-library-fold.mini .front { height: 43.75%; border-radius: 1.5px 1.5px 2.5px 2.5px; }
.scribe-pdf-viewer .scribe-library-fold.mini .paper { box-shadow: 0 0 0 .5px var(--scribe-line-strong); }
.scribe-pdf-viewer .scribe-library-fold .paper.reserved { box-shadow: 0 0 0 1px transparent; }
.scribe-pdf-viewer .scribe-library-fold .paper.reserved img { opacity: .4; filter: grayscale(.5); }
.scribe-pdf-viewer .scribe-library-fold .paper.reserved::after { opacity: 1; border: 1.5px dashed var(--scribe-accent); background: var(--scribe-accent-wash); }
.scribe-pdf-viewer .scribe-library-fold .paper.leaving { pointer-events: none; }
.scribe-pdf-viewer .scribe-library-card.folder.drop .scribe-library-fold, .scribe-pdf-viewer .scribe-library-row.folder.drop .scribe-library-fold { --fold-back: color-mix(in srgb, var(--scribe-accent) 30%, var(--scribe-surface)); --fold-front: color-mix(in srgb, var(--scribe-accent) 18%, var(--scribe-surface)); --fold-line: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-card.folder.drop .scribe-library-fold .front, .scribe-pdf-viewer .scribe-library-row.folder.drop .scribe-library-fold .front { transform: perspective(260px) rotateX(-12deg); }
.scribe-pdf-viewer .scribe-library-card.folder.landed, .scribe-pdf-viewer .scribe-library-row.folder.landed { transition: background-color 400ms ease, border-color 400ms ease, box-shadow 400ms ease; }
/* A folder card's size sits against the right edge with no dot before it, at least 2px from the count; the dot stays in the text, hidden, so the overflow tooltip reads as a line. */
.scribe-pdf-viewer .scribe-library-card.folder .meta > .fact + .fact { margin-left: auto; padding-left: 2px; }
.scribe-pdf-viewer .scribe-library-card.folder .meta > .fact > .sep { display: none; }
/* The undo line never wraps: its text gives way so Undo is not the part the one-line height hides. */
.scribe-pdf-viewer .scribe-library-card.folder .meta.live, .scribe-pdf-viewer .scribe-library-card.vacated.doc .meta.live { opacity: 1; color: var(--scribe-ink-2); gap: 6px; flex-wrap: nowrap; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-card.folder .meta.live > .t, .scribe-pdf-viewer .scribe-library-card.vacated.doc .meta.live > .t { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.scribe-pdf-viewer .scribe-library-card.folder .meta.live > .undo, .scribe-pdf-viewer .scribe-library-card.vacated.doc .meta.live > .undo { flex: none; }
/* Too narrow for any word beside Undo: the word and its dot go, and Undo's tooltip carries the sentence. */
.scribe-pdf-viewer .scribe-library-surface .live.bare > :not(.undo) { display: none; }
.scribe-pdf-viewer .scribe-library-card.folder .meta .undo, .scribe-pdf-viewer .scribe-library-card.vacated.doc .meta .undo, .scribe-pdf-viewer .scribe-library-row.folder .undo { color: var(--scribe-accent); font-weight: 600; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-card.folder .meta .undo:hover, .scribe-pdf-viewer .scribe-library-card.vacated.doc .meta .undo:hover, .scribe-pdf-viewer .scribe-library-row.folder .undo:hover { text-decoration: underline; }
@media (prefers-reduced-motion: reduce) { .scribe-pdf-viewer .scribe-library-fold .paper, .scribe-pdf-viewer .scribe-library-fold .paper img, .scribe-pdf-viewer .scribe-library-fold .paper::after, .scribe-pdf-viewer .scribe-library-fold .front { transition: none; } }
.scribe-pdf-viewer .scribe-library-row.folder .roll { color: var(--scribe-ink-3); font-variant-numeric: tabular-nums; font-size: 12.5px; }
.scribe-pdf-viewer .scribe-library-row.folder .roll.pg { font-size: 13px; }
/* A zero flex basis makes the tally yield its whole width before the name yields any. */
.scribe-pdf-viewer .scribe-library-row.folder .cnt { display: block; color: var(--scribe-ink-3); font-size: 12.5px; flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-row.folder .cnt > * + * { margin-left: 5px; }
/* The undo line is the exception: its Undo must stay reachable in the compact rows too. */
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-row.folder:not(.cf) .cnt:not(.live) { display: none; }
.scribe-pdf-viewer .scribe-library-row .fi { width: 18px; height: 18px; color: var(--scribe-ink-2); flex-shrink: 0; }
/* 42px is a page thumbnail's width with its border, so names start on one edge whatever fills the slot. */
.scribe-pdf-viewer .scribe-library-row.cf .fthumb { width: 42px; height: 52px; display: flex; align-items: center; justify-content: center; color: var(--scribe-ink-2); flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-row.cf .fthumb .fi { width: 26px; height: 26px; }
.scribe-pdf-viewer .scribe-library-card.folder.drop { background: color-mix(in srgb, var(--scribe-accent) 14%, var(--scribe-surface)); border-color: var(--scribe-accent); box-shadow: inset 0 0 0 1px var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-row.folder.drop { background: color-mix(in srgb, var(--scribe-accent) 14%, var(--scribe-surface)); box-shadow: inset 0 0 0 2px var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-card.folder.own { background: color-mix(in srgb, var(--scribe-ink) 3%, var(--scribe-surface)); border-color: color-mix(in srgb, var(--scribe-ink) 38%, transparent); box-shadow: none; }
.scribe-pdf-viewer .scribe-library-row.folder.own { background: color-mix(in srgb, var(--scribe-ink) 3%, var(--scribe-surface)); box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--scribe-ink) 38%, transparent); }
/* While its card is dragged, the fold itself shows as a dashed slot, so the slot has the fold's size and place in any card. */
.scribe-pdf-viewer .scribe-library-card.folder .scribe-library-fold::after { content: ''; position: absolute; inset: 0; box-sizing: border-box; border: 1.5px dashed var(--scribe-accent); border-radius: 4px; background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); opacity: 0; pointer-events: none; }
.scribe-pdf-viewer .scribe-library-card.folder.dragging .scribe-library-fold::after { opacity: 1; transition: opacity 140ms ease; }
.scribe-pdf-viewer .scribe-library-card.folder.dragging .scribe-library-fold > * { visibility: hidden; }
.scribe-pdf-viewer .scribe-library-card.folder.vacated { border-style: dashed; cursor: default; }
.scribe-pdf-viewer .scribe-library-card.folder.vacated:hover { border-color: color-mix(in srgb, var(--scribe-ink) 14%, transparent); }
.scribe-pdf-viewer .scribe-library-card.folder.vacated .scribe-library-fold, .scribe-pdf-viewer .scribe-library-row.folder.vacated .scribe-library-fold { opacity: .35; }
.scribe-pdf-viewer .scribe-library-card.folder.vacated .title, .scribe-pdf-viewer .scribe-library-row.folder.vacated .t { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-row.folder.vacated { cursor: default; }
.scribe-pdf-viewer .scribe-library-row.folder.vacated:hover { background: none; }
.scribe-pdf-viewer .scribe-library-row.vacated.doc { cursor: default; }
.scribe-pdf-viewer .scribe-library-row.vacated.doc:hover { background: none; }
.scribe-pdf-viewer .scribe-library-row.vacated.doc .nm img { opacity: .35; }
.scribe-pdf-viewer .scribe-library-row.vacated.doc .nm .t { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-row.vacated.doc .nm .cnt { margin-left: 8px; }
.scribe-pdf-viewer .scribe-library-card.vacated.doc { border-style: dashed; cursor: default; }
.scribe-pdf-viewer .scribe-library-card.vacated.doc:hover { border-color: color-mix(in srgb, var(--scribe-ink) 14%, transparent); }
.scribe-pdf-viewer .scribe-library-card.vacated.doc img.thumb { opacity: .35; }
.scribe-pdf-viewer .scribe-library-card.vacated.doc .title { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-picker { position: absolute; z-index: 66; width: 300px; box-sizing: border-box; background: var(--scribe-surface); border: 1px solid var(--scribe-line); border-radius: 8px; box-shadow: var(--scribe-menu-shadow); font-size: 13px; line-height: 18px; color: var(--scribe-ink); -webkit-user-select: none; user-select: none; }
.scribe-pdf-viewer .scribe-library-picker .pk-head { display: flex; align-items: center; gap: 8px; padding: 9px 8px 7px 12px; cursor: grab; border-bottom: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-picker .pk-head.dragging { cursor: grabbing; }
.scribe-pdf-viewer .scribe-library-picker .pk-title { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-picker .pk-x { width: 22px; height: 22px; border: none; background: none; border-radius: 5px; color: var(--scribe-ink-3); font: inherit; font-size: 16px; line-height: 1; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-picker .pk-x:hover { background: var(--scribe-hover); color: var(--scribe-ink); }
.scribe-pdf-viewer .scribe-library-picker .scribe-library-field { margin: 8px 8px 4px; width: auto; }
.scribe-pdf-viewer .scribe-library-picker .scribe-library-search { width: 100%; }
.scribe-pdf-viewer .scribe-library-picker .pk-tree { max-height: 220px; overflow-y: auto; padding: 2px 4px 4px; }
.scribe-pdf-viewer .scribe-library-picker .pk-row { display: flex; align-items: center; gap: 7px; height: 26px; padding: 0 8px 0 calc(8px + var(--lvl, 0) * 16px); border-radius: 4px; cursor: pointer; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-picker .pk-row:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-picker .pk-row.on { background: var(--scribe-active); box-shadow: inset 2px 0 0 var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-picker .pk-row.off { color: var(--scribe-ink-3); cursor: default; }
.scribe-pdf-viewer .scribe-library-picker .pk-row.off:hover { background: none; }
.scribe-pdf-viewer .scribe-library-picker .pk-row .fi { width: 15px; height: 15px; display: inline-flex; color: var(--scribe-ink-2); flex: none; }
.scribe-pdf-viewer .scribe-library-picker .pk-row.off .fi { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-picker .pk-row .n { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.scribe-pdf-viewer .scribe-library-picker .pk-row .m { margin-left: auto; font-size: 11.5px; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-picker .pk-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 8px; border-top: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-picker .pk-foot .scribe-library-btn { padding: 5px 12px; }
.scribe-pdf-viewer .scribe-library-picker .pk-foot .scribe-library-btn:disabled { opacity: .5; cursor: default; }
.scribe-pdf-viewer .scribe-library-rename { font: inherit; color: var(--scribe-ink); background: var(--scribe-canvas); border: 1px solid var(--scribe-accent); border-radius: 4px; outline: none; box-sizing: border-box; padding: 0 3px; margin: -1px -4px; width: calc(100% + 8px); min-width: 0; }
.scribe-pdf-viewer .scribe-library-card .title:has(> .scribe-library-rename), .scribe-pdf-viewer .scribe-library-row .nm:has(.scribe-library-rename) { overflow: visible; }
.scribe-pdf-viewer .scribe-library-card .title .scribe-library-rename { display: block; field-sizing: content; max-height: calc(2lh + 2px); resize: none; overflow: hidden; }
.scribe-pdf-viewer .scribe-library-row .scribe-library-rename { flex: 1 1 auto; font-weight: 600; }
.scribe-pdf-viewer .scribe-library-row .tt:has(> .scribe-library-rename) { flex-grow: 1; }
.scribe-pdf-viewer .scribe-library-card.other { cursor: default; opacity: .55; }
.scribe-pdf-viewer .scribe-library-card.other:hover { border-color: color-mix(in srgb, var(--scribe-ink) 14%, transparent); }
.scribe-pdf-viewer .scribe-library-card.other .fthumb { aspect-ratio: 3 / 4; display: flex; align-items: center; justify-content: center; background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-card.other .fthumb .fi { width: 46px; height: 46px; }
.scribe-pdf-viewer .scribe-library-card.portfolio > img.thumb { display: none; }
.scribe-pdf-viewer .scribe-library-card.portfolio .fthumb { aspect-ratio: 3 / 4; display: flex; align-items: center; justify-content: center; background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-card.portfolio .fthumb .fi { width: 46px; height: 46px; }
.scribe-pdf-viewer .scribe-library-row.other { cursor: default; opacity: .55; }
.scribe-pdf-viewer .scribe-library-row.other:hover { background: none; }
/* Keep after the .vacated and .other cursor rules so dragging over them still shows the grabbing cursor. */
.scribe-pdf-viewer .scribe-library-surface.card-drag, .scribe-pdf-viewer .scribe-library-surface.card-drag * { cursor: grabbing; }
.scribe-pdf-viewer .scribe-library-surface.card-drag.chip-drag, .scribe-pdf-viewer .scribe-library-surface.card-drag.chip-drag * { cursor: default; }
/* Keep after all .scribe-library-hbtn padding rules of equal specificity so .icon-only wins. */
.scribe-pdf-viewer .scribe-library-hbtn.icon-only .scribe-library-sort-lbl, .scribe-pdf-viewer .scribe-library-hbtn.icon-only .scribe-library-add-lbl, .scribe-pdf-viewer .scribe-library-hbtn.icon-only svg.chev { display: none; }
.scribe-pdf-viewer .scribe-library-hbtn.icon-only { padding: 0 5px; }
.scribe-pdf-viewer .scribe-library-bar-controls[hidden], .scribe-pdf-viewer .scribe-library-bar-controls > [hidden] { display: none !important; }
.scribe-pdf-viewer .scribe-finder-start { flex: 0 0 auto !important; }
.scribe-pdf-viewer .scribe-finder-end { flex: 1 1 0% !important; min-width: 0; }
.scribe-pdf-viewer .scribe-finder-start .scribe-library-title { padding-right: 0; }
.scribe-pdf-viewer .scribe-finder-name { display: inline-flex; position: relative; min-width: 0; -webkit-app-region: no-drag; }
.scribe-pdf-viewer .scribe-finder-name:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: 1px; border-radius: 3px; }
.scribe-pdf-viewer .scribe-library-finder-label { position: absolute; inset: 0; overflow: hidden; white-space: pre; }
.scribe-pdf-viewer .scribe-library-name-piece { display: flex; flex: none; overflow: hidden; white-space: pre; visibility: hidden; }
.scribe-pdf-viewer .scribe-library-name-piece::before { content: attr(data-ink); flex: none; }
.scribe-pdf-viewer .scribe-library-name-piece.tail { justify-content: flex-end; }
.scribe-pdf-viewer .scribe-finder-name.clipping .scribe-library-name-piece { visibility: visible; }
.scribe-pdf-viewer .scribe-finder-name.clipping .scribe-library-finder-label { visibility: hidden; }
.scribe-pdf-viewer .scribe-finder-controls { flex: 1; position: relative; height: 28px; margin-left: 8px; }
.scribe-pdf-viewer .scribe-finder-controls > * { position: absolute; right: var(--finder-right); width: var(--finder-width); min-width: 0; margin: 0; box-sizing: border-box; }
.scribe-pdf-viewer .scribe-finder-controls > [hidden] { display: inline-flex !important; opacity: 0; visibility: hidden; pointer-events: none; }
@property --scribe-finder-travel { syntax: '<length>'; inherits: false; initial-value: 0px; }
.scribe-pdf-viewer .scribe-finder-controls .scribe-library-field { right: auto; left: var(--finder-left); width: var(--finder-width); top: var(--scribe-finder-travel); overflow: hidden; cursor: text; }
.scribe-pdf-viewer .scribe-finder-controls .finder-row-field { clip-path: inset(clamp(0px, calc(var(--finder-lip) - var(--scribe-finder-travel)), 28px) 0 0); }
.scribe-pdf-viewer .scribe-finder-controls > .scribe-library-find { left: 0; right: auto; width: 28px; }
.scribe-pdf-viewer .scribe-finder-controls .scribe-library-clear { flex: none; }
.scribe-pdf-viewer .scribe-finder-controls .scribe-library-hbtn { width: 100%; min-width: 0; overflow: hidden; }
.scribe-pdf-viewer .scribe-finder-controls .finder-icon-only .scribe-library-hbtn { padding-inline: 5px; }
.scribe-pdf-viewer .scribe-finder-controls .finder-icon-only .scribe-library-hbtn > :not(:first-child) { opacity: 0; }
.scribe-pdf-viewer .scribe-library-finder-row { flex: none; height: 0; overflow: hidden; background: var(--scribe-surface); }
.scribe-pdf-viewer .scribe-library-title-context { z-index: 100; width: max-content; max-width: calc(100% - 8px); max-height: calc(100% - 8px); overflow-y: auto; box-sizing: border-box; }
.scribe-pdf-viewer .scribe-library-title-context .folder-name { padding: 5px 10px; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; white-space: normal; }
.scribe-pdf-viewer .scribe-library-title-context .menu-icon { display: inline-flex; flex: none; width: 16px; height: 16px; }
@media (prefers-reduced-motion: no-preference) {
  .scribe-pdf-viewer .scribe-finder-motion { --finder-move: 220ms cubic-bezier(.333333, 0, .666667, 1); }
  .scribe-pdf-viewer .scribe-finder-motion .scribe-finder-controls > * {
    transition: width var(--finder-move), left var(--finder-move), right var(--finder-move), --scribe-finder-travel var(--finder-move), opacity var(--finder-move), visibility 0s;
  }
  .scribe-pdf-viewer .scribe-finder-motion .scribe-finder-controls > [hidden] { transition-delay: 0s, 0s, 0s, 0s, 0s, 220ms; }
  .scribe-pdf-viewer .scribe-finder-motion .scribe-library-name-piece { transition: width var(--finder-move); }
  .scribe-pdf-viewer .scribe-finder-motion .scribe-library-hbtn { transition: padding var(--finder-move); }
  .scribe-pdf-viewer .scribe-finder-motion .scribe-library-hbtn > :not(:first-child) { transition: opacity var(--finder-move); }
  .scribe-pdf-viewer .scribe-library-finder-row.scribe-finder-motion { transition: height var(--finder-move); }
}
.scribe-pdf-viewer .scribe-library-menu-head { padding: 5px 10px 3px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: var(--scribe-ink-3); user-select: none; }
.scribe-pdf-viewer .scribe-library-more-menu .scribe-library-menu-item.ic svg { visibility: visible; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-card .meta.fb { opacity: 1; gap: 6px; flex-wrap: nowrap; height: auto; }
.scribe-pdf-viewer .scribe-library-surface .meta .err, .scribe-pdf-viewer .scribe-library-surface .m2 .err, .scribe-pdf-viewer .scribe-library-row .err { color: var(--scribe-danger); }
.scribe-pdf-viewer .scribe-library-surface .undo { font: inherit; font-size: 12px; font-weight: 600; line-height: inherit; color: var(--scribe-accent); background: none; border: none; padding: 0 5px; margin: 0; border-radius: 4px; cursor: pointer; vertical-align: baseline; }
.scribe-pdf-viewer .scribe-library-surface .undo:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-confirm-scrim { position: absolute; inset: 0; z-index: 70; background: rgba(15, 18, 26, .42); display: flex; align-items: center; justify-content: center; }
.scribe-pdf-viewer .scribe-library-confirm { width: min(430px, calc(100% - 32px)); box-sizing: border-box; padding: 16px; background: var(--scribe-surface); border: 1px solid var(--scribe-line); border-radius: 12px; box-shadow: var(--scribe-menu-shadow); color: var(--scribe-ink); font-size: 13px; line-height: 1.5; -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-confirm .ttl { font-size: 15px; font-weight: 650; margin-bottom: 10px; }
.scribe-pdf-viewer .scribe-library-confirm .id { display: flex; gap: 10px; align-items: center; padding: 8px; border: 1px solid var(--scribe-line); border-radius: 8px; margin-bottom: 12px; }
.scribe-pdf-viewer .scribe-library-confirm .id img { width: 38px; height: 50px; object-fit: cover; object-position: top; border: 1px solid var(--scribe-line-strong); background: #fff; flex: none; }
.scribe-pdf-viewer .scribe-library-confirm .id .n { font-weight: 600; }
.scribe-pdf-viewer .scribe-library-confirm .id .m { font-size: 12px; color: var(--scribe-ink-2); margin-top: 1px; }
.scribe-pdf-viewer .scribe-library-confirm ul { margin: 8px 0; padding-left: 18px; }
.scribe-pdf-viewer .scribe-library-confirm li { margin: 2px 0; }
.scribe-pdf-viewer .scribe-library-confirm .note { font-size: 12px; color: var(--scribe-ink-2); margin-top: 8px; }
.scribe-pdf-viewer .scribe-library-confirm .foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.scribe-pdf-viewer .scribe-library-confirm .foot button { appearance: none; background: none; border: 1px solid var(--scribe-line-strong); border-radius: 7px; padding: 7px 14px; font: inherit; font-size: 13px; color: var(--scribe-ink); cursor: pointer; }
.scribe-pdf-viewer .scribe-library-confirm .foot button:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-confirm .foot button:focus-visible { outline: 2px solid var(--scribe-accent-ring); outline-offset: 1px; }
.scribe-pdf-viewer .scribe-library-confirm .foot button.danger { background: var(--scribe-danger); border-color: var(--scribe-danger); color: #fff; font-weight: 650; }
.scribe-pdf-viewer .scribe-library-confirm .foot button.danger:hover { filter: brightness(.94); }
.scribe-pdf-viewer .scribe-library-confirm .foot button.primary { background: var(--scribe-accent); border-color: var(--scribe-accent); color: #fff; font-weight: 650; }
.scribe-pdf-viewer .scribe-library-confirm .foot button.primary:hover { filter: brightness(.94); }
.scribe-pdf-viewer .scribe-library-confirm .id .fth { width: 38px; height: 50px; flex: none; display: flex; align-items: center; justify-content: center; border: 1px solid var(--scribe-line-strong); background: color-mix(in srgb, var(--scribe-ink) 5%, var(--scribe-canvas)); color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-confirm .id .fth svg { width: 24px; height: 24px; }
.scribe-pdf-viewer .scribe-library-storage { width: 560px; max-width: calc(100% - 44px); margin: 28px auto 0; border: 1px solid color-mix(in srgb, var(--scribe-ink) 14%, transparent); border-radius: 10px; background: var(--scribe-surface); padding: 20px 24px 18px; box-sizing: border-box; font-size: 13px; line-height: 1.5; -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-storage .back { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: 12.5px; font-weight: 600; color: var(--scribe-accent); background: none; border: none; cursor: pointer; padding: 2px 6px 2px 2px; margin: 0 0 10px -2px; border-radius: 5px; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-storage .back:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-storage .back svg { width: 14px; height: 14px; flex: none; }
.scribe-pdf-viewer .scribe-library-storage h3 { margin: 0 0 2px; font-size: 15px; font-weight: 650; }
.scribe-pdf-viewer .scribe-library-storage .sub { color: var(--scribe-ink-2); margin-bottom: 12px; }
.scribe-pdf-viewer .scribe-library-storage .row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 4px 14px; align-items: center; padding: 8px 0; border-top: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-storage .row .l { font-weight: 600; }
.scribe-pdf-viewer .scribe-library-storage .row .d { font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-storage .row .sz { color: var(--scribe-ink-2); font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-storage button.act { font: inherit; font-size: 13px; padding: 5px 11px; border-radius: 7px; border: 1px solid var(--scribe-line-strong); background: none; color: var(--scribe-ink); cursor: pointer; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-storage button.act:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-storage button.act:focus-visible { outline: 2px solid var(--scribe-accent-ring); outline-offset: 1px; }
.scribe-pdf-viewer .scribe-library-storage button.act:disabled { color: var(--scribe-ink-3); cursor: default; background: none; }
.scribe-pdf-viewer .scribe-library-storage button.act.danger { color: var(--scribe-danger); border-color: color-mix(in srgb, var(--scribe-danger) 45%, transparent); }
.scribe-pdf-viewer .scribe-library-storage button.act.danger:hover { background: var(--scribe-danger-soft); }
.scribe-pdf-viewer .scribe-library-storage button.act.danger:disabled { color: var(--scribe-ink-3); border-color: var(--scribe-line-strong); background: none; }
.scribe-pdf-viewer .scribe-library-storage button.act.primary { background: var(--scribe-accent); border-color: var(--scribe-accent); color: #fff; font-weight: 650; }
.scribe-pdf-viewer .scribe-library-storage .loc { padding-top: 10px; border-top: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-storage .loc .lt { font-weight: 600; margin-bottom: 6px; }
.scribe-pdf-viewer .scribe-library-storage .opt { display: flex; gap: 9px; align-items: flex-start; padding: 5px 0; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-storage .opt input { margin: 3px 0 0; accent-color: var(--scribe-accent); flex: none; }
.scribe-pdf-viewer .scribe-library-storage .opt .ol { font-weight: 600; }
.scribe-pdf-viewer .scribe-library-storage .opt .od { font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-storage .mv { display: flex; gap: 8px; align-items: center; justify-content: flex-end; padding: 6px 0 2px; font-size: 12.5px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-storage .mv[hidden] { display: none; }
.scribe-pdf-viewer .scribe-library-storage .inv { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-storage .inv .lt { font-weight: 600; margin-bottom: 6px; }
.scribe-pdf-viewer .scribe-library-storage .inv .rows > .d { font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-storage .inv .disc { display: flex; align-items: center; gap: 6px; width: 100%; padding: 2px 0; font: inherit; font-weight: 600; color: var(--scribe-ink); background: none; border: none; border-radius: 5px; text-align: left; cursor: pointer; }
.scribe-pdf-viewer .scribe-library-storage .inv .disc:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-storage .inv .disc:focus-visible { outline: 2px solid var(--scribe-accent-ring); outline-offset: 1px; }
.scribe-pdf-viewer .scribe-library-storage .inv .disc .chev { display: inline-flex; width: 12px; height: 12px; flex: none; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-storage .inv .disc .chev svg { transform: rotate(-90deg); }
.scribe-pdf-viewer .scribe-library-storage .inv .disc[aria-expanded="true"] .chev svg { transform: none; }
.scribe-pdf-viewer .scribe-library-storage .inv .disc .n { color: var(--scribe-ink-3); font-weight: 500; }
.scribe-pdf-viewer .scribe-library-storage .row .sz:not(:empty) { min-width: 62px; }
.scribe-pdf-viewer .scribe-library-storage .row .m { font-size: 12px; color: var(--scribe-ink-2); }
.scribe-pdf-viewer .scribe-library-storage .ph { display: inline-block; width: 44px; height: 10px; border-radius: 5px; background: var(--scribe-line-strong); vertical-align: -1px; }
.scribe-pdf-viewer .scribe-library-storage .ph.count { width: 84px; }
.scribe-pdf-viewer .scribe-library-storage .ph.wide { width: 128px; }
.scribe-pdf-viewer .scribe-library-storage .ph.total { width: 96px; }
.scribe-pdf-viewer .scribe-library-storage .row .acts { display: flex; gap: 6px; }
.scribe-pdf-viewer .scribe-library-surface:not(.column) .scribe-library-storage .row:has(> .acts > :nth-child(3)) { grid-template-columns: minmax(0, 1fr) auto; }
.scribe-pdf-viewer .scribe-library-surface:not(.column) .scribe-library-storage .row:has(> .acts > :nth-child(3)) > div:first-child { grid-area: 1 / 1; }
.scribe-pdf-viewer .scribe-library-surface:not(.column) .scribe-library-storage .row:has(> .acts > :nth-child(3)) > .sz { grid-area: 1 / 2 / 3 / 3; }
.scribe-pdf-viewer .scribe-library-surface:not(.column) .scribe-library-storage .row:has(> .acts > :nth-child(3)) > .acts { grid-area: 2 / 1; justify-self: start; flex-wrap: wrap; }
.scribe-pdf-viewer .scribe-library-storage .foot { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--scribe-line); }
.scribe-pdf-viewer .scribe-library-storage .foot .tot { color: var(--scribe-ink-2); font-variant-numeric: tabular-nums; }
/* The Library Storage sheet in the column. */
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-body:has(> .scribe-library-storage) { background: var(--scribe-surface); }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage { width: auto; max-width: none; margin: 0; border: none; border-radius: 0; padding: 0 0 6px; container-type: inline-size; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .sub { margin: 0; padding: 10px 14px 12px; font-size: 12.5px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row { grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; align-items: start; padding: 10px 14px 12px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row > div:first-child { display: contents; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .l { grid-area: 1 / 1; overflow-wrap: anywhere; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .sz { grid-area: 1 / 2; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .d { grid-area: 2 / 1 / 3 / -1; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row > .act, .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row > .acts { grid-area: 3 / 1 / 4 / -1; justify-self: start; margin-top: 6px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .acts { flex-wrap: wrap; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta .m { grid-area: 2 / 1 / 3 / -1; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta .d { grid-area: 3 / 1 / 4 / -1; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta > .act, .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta > .acts { grid-area: 4 / 1 / 5 / -1; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .loc, .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .inv { margin: 0; padding: 0; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .loc { padding-bottom: 8px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .lt { margin: 0; padding: 11px 14px 4px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .opt { padding: 5px 14px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .mv { flex-wrap: wrap; justify-content: flex-start; gap: 7px 8px; padding: 2px 14px 8px 36px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .mv > span { flex: 1 1 100%; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .inv .rows > .d { padding: 0 14px 10px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .inv .rows > .row:first-child { border-top: none; padding-top: 6px; }
.scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .foot { flex-wrap: wrap; gap: 8px 12px; margin: 0; padding: 12px 14px; }
@container (min-width: 400px) {
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row { grid-template-columns: minmax(0, 1fr) auto auto; column-gap: 14px; align-items: center; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row:has(> .acts) { grid-template-columns: minmax(0, 1fr) auto; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .d { grid-area: 2 / 1; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .sz { grid-area: 1 / 2 / 3 / 3; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row > .act { grid-area: 1 / 3 / 3 / 4; margin-top: 0; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta .m { grid-area: 2 / 1; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta .d { grid-area: 3 / 1; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta .sz { grid-area: 1 / 2 / 4 / 3; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta > .act { grid-area: 1 / 3 / 4 / 4; }
}
@container (max-width: 239px) {
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .l { grid-area: 1 / 1 / 2 / -1; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row > .act, .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row > .acts { grid-area: 3 / 1; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row .sz { grid-area: 3 / 2; align-self: center; margin-top: 6px; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta > .act, .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta > .acts { grid-area: 4 / 1; }
  .scribe-pdf-viewer .scribe-library-surface.column .scribe-library-storage .row.meta .sz { grid-area: 4 / 2; }
}
/* Start screen: one sheet with the two ways in, and one Recent list of folders and files. */
.scribe-pdf-viewer .scribe-library-sheet { width: 560px; max-width: calc(100% - 44px); margin: 44px auto 0; border: 1px solid color-mix(in srgb, var(--scribe-ink) 14%, transparent); border-radius: 10px; background: var(--scribe-surface); padding: 26px 28px 22px; box-sizing: border-box; -webkit-user-select: text; user-select: text; }
.scribe-pdf-viewer .scribe-library-sheet-acts { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.scribe-pdf-viewer .scribe-library-sheet-act { border: 1px solid var(--scribe-line-strong); border-radius: 8px; padding: 14px 14px 12px; display: flex; flex-direction: column; align-items: stretch; gap: 6px; cursor: pointer; background: var(--scribe-surface); color: var(--scribe-ink); font: inherit; text-align: left; }
.scribe-pdf-viewer .scribe-library-sheet-act:hover { border-color: var(--scribe-accent); background: color-mix(in srgb, var(--scribe-accent) 4%, var(--scribe-surface)); }
.scribe-pdf-viewer .scribe-library-sheet-act:focus-visible { outline: 2px solid var(--scribe-accent); outline-offset: 1px; }
.scribe-pdf-viewer .scribe-library-sheet-act .t { display: flex; align-items: center; gap: 8px; font-weight: 650; font-size: 14px; }
.scribe-pdf-viewer .scribe-library-sheet-act .t .ic { display: inline-flex; width: 18px; height: 18px; color: var(--scribe-ink-2); flex-shrink: 0; }
.scribe-pdf-viewer .scribe-library-sheet-act .kbd { margin-left: auto; font-size: 11.5px; font-weight: 400; color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-sheet-act .d { font-size: 12.5px; color: var(--scribe-ink-2); line-height: 1.45; }
.scribe-pdf-viewer .scribe-library-sheet .scribe-library-recent { margin: 16px 0 0; }
.scribe-pdf-viewer .scribe-library-sheet-hint { text-align: center; font-size: 12.5px; color: var(--scribe-ink-3); margin-top: 14px; }
@media (max-width: 640px) { .scribe-pdf-viewer .scribe-library-sheet-acts { grid-template-columns: 1fr; } }
/* Just added: the row a drop or Add PDFs… lands in, with a way to take each copy back, until the user is done with it. */
.scribe-pdf-viewer .scribe-library-shelf-label { display: flex; align-items: center; gap: 12px; margin: 4px 0 10px; font-size: 12px; min-width: 0; }
.scribe-pdf-viewer .scribe-library-shelf-label .h { font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--scribe-ink-2); white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-shelf-label .note { color: var(--scribe-ink-2); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-shelf-label .done { margin-left: auto; font: inherit; font-size: 13px; font-weight: 600; color: var(--scribe-accent); background: none; border: none; cursor: pointer; padding: 2px 6px; border-radius: 5px; white-space: nowrap; }
.scribe-pdf-viewer .scribe-library-shelf-label .done:hover { background: var(--scribe-hover); }
.scribe-pdf-viewer .scribe-library-grid.shelf .scribe-library-card { border-color: var(--scribe-accent); }
.scribe-pdf-viewer .scribe-library-card .shelf-act { margin-top: 6px; padding: 0; border: none; background: none; font: inherit; font-size: 12px; font-weight: 600; color: var(--scribe-accent); cursor: pointer; }
.scribe-pdf-viewer .scribe-library-card .shelf-act:hover { text-decoration: underline; }
.scribe-pdf-viewer .scribe-library-menu .scribe-library-menu-item.disabled { color: var(--scribe-ink-3); cursor: default; }
.scribe-pdf-viewer .scribe-library-menu .scribe-library-menu-item.disabled svg { color: var(--scribe-ink-3); }
.scribe-pdf-viewer .scribe-library-menu .scribe-library-menu-item.disabled:hover { background: none; }
`;
  document.head.appendChild(style);
};

/**
 * Animate a card or row dropped onto a viewer pane into the newly opened document.
 * A document already open there is kept in view until the new one takes its place.
 * @param {?HTMLElement} pageImg - The drag ghost's page, an image or the canvas copy of one, at the size it had at release; null for a row's chip.
 * @param {?import('../viewer.js').ScribeViewer} target - The viewer the document will open in, when it exists at the drop.
 * @param {HTMLElement} host - The app's root element, which holds the banners the landing stacks under.
 * @param {?{left: number, top: number, width: number, height: number}} [ahead] - Viewport bounds for a split viewer pane being created by the drop, covered by a backdrop until the document renders.
 * @returns {{arrive: (viewer: import('../viewer.js').ScribeViewer) => void, cancel: () => void}} `arrive` names the viewer the document opened in, and `cancel` ends the landing at once.
 */
const landCard = (pageImg, target, host, ahead = null) => {
  const from = pageImg ? pageImg.getBoundingClientRect() : null;
  const cs = pageImg ? getComputedStyle(pageImg) : null;
  /**
   * The clip that keeps the flying page and its shadow inside the document area it lands in.
   * @param {DOMRect} box
   * @param {DOMRect} area
   */
  const clipTo = (box, area) => `inset(${area.top - box.top}px ${box.right - area.right}px ${box.bottom - area.bottom}px ${area.left - box.left}px)`;
  /** @type {?HTMLDivElement} */
  let veil = null;
  /**
   * A copy of the open document's pages that were in view at the release.
   * @type {?HTMLElement}
   */
  let outgoing = null;
  /** @type {?Animation} */
  let held = null;
  const sc = target?.scrollContainer;
  if (sc || ahead) {
    const r = sc ? sc.getBoundingClientRect() : /** @type {NonNullable<typeof ahead>} */ (ahead);
    let bg = '#fff';
    for (let el = /** @type {?HTMLElement} */ (sc ?? host); el; el = el.parentElement) {
      const c = getComputedStyle(el).backgroundColor;
      if (c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)') { bg = c; break; }
    }
    veil = document.createElement('div');
    veil.className = 'scribe-landing-veil';
    Object.assign(veil.style, {
      position: 'fixed',
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
      // Under the drop target, which fades out over the open document's pages.
      zIndex: '31',
      pointerEvents: 'none',
      background: bg,
    });
    host.appendChild(veil);
    const inView = sc ? (target?.pageContainerArr ?? []).filter((pc) => {
      if (!pc || !pc.isConnected) return false;
      const b = pc.getBoundingClientRect();
      return b.bottom > r.top && b.top < r.bottom && b.right > r.left && b.left < r.right;
    }) : [];
    if (sc && inView.length) {
      // The viewer drops its own pages as soon as the new document opens, so the ones in view are copied.
      // The copy keeps every element between the scroll area and the pages, so the zoom and the styles that reach the pages through them still apply.
      outgoing = /** @type {HTMLElement} */ (sc.cloneNode(false));
      let holder = outgoing;
      /** @type {HTMLElement[]} */
      const between = [];
      for (let el = inView[0].parentElement; el && el !== sc; el = el.parentElement) between.unshift(el);
      for (const el of between) holder = holder.appendChild(/** @type {HTMLElement} */(el.cloneNode(false)));
      for (const pc of inView) {
        const twin = /** @type {HTMLElement} */ (pc.cloneNode(true));
        const drawn = pc.querySelectorAll('canvas');
        twin.querySelectorAll('canvas').forEach((c, i) => {
          if (drawn[i].width && drawn[i].height) c.getContext('2d')?.drawImage(drawn[i], 0, 0);
        });
        holder.appendChild(twin);
      }
      outgoing.removeAttribute('tabindex');
      outgoing.inert = true;
      Object.assign(outgoing.style, {
        position: 'absolute', left: '0', top: '0', margin: '0', overflow: 'hidden',
      });
      veil.appendChild(outgoing);
      outgoing.scrollLeft = sc.scrollLeft;
      outgoing.scrollTop = sc.scrollTop;
    }
  }
  /** @type {?HTMLElement} */
  let copy = null;
  if (pageImg && from && cs) {
    // A cloned canvas is blank, so a canvas page is drawn into a new one.
    if (pageImg instanceof HTMLCanvasElement) {
      const c = document.createElement('canvas');
      c.width = pageImg.width;
      c.height = pageImg.height;
      c.getContext('2d')?.drawImage(pageImg, 0, 0);
      copy = c;
    } else copy = /** @type {HTMLElement} */ (pageImg.cloneNode(true));
  }
  if (copy && from && cs) {
    copy.className = 'scribe-card-landing';
    // The shadow and corners the page was carried in belong to its card, the image's parent.
    const carried = outgoing && pageImg?.parentElement ? getComputedStyle(pageImg.parentElement) : null;
    Object.assign(copy.style, {
      position: 'fixed',
      left: `${from.left}px`,
      top: `${from.top}px`,
      width: `${from.width}px`,
      height: `${from.height}px`,
      margin: '0',
      zIndex: '34',
      pointerEvents: 'none',
      objectFit: 'cover',
      objectPosition: 'top',
      border: cs.border,
      borderRadius: carried ? carried.borderRadius : cs.borderRadius,
      boxShadow: carried ? carried.boxShadow : cs.boxShadow,
      outline: carried ? '1px solid transparent' : '',
      background: cs.backgroundColor || '#fff',
      clipPath: sc ? clipTo(from, sc.getBoundingClientRect()) : '',
    });
    host.appendChild(copy);
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    copy?.remove();
    veil?.remove();
    outgoing?.remove();
    held?.cancel();
  };
  // The open document's pages go before the new document's other pages come, so the text of the two never visibly overlaps.
  const OUT_FROM = 120;
  const OUT_TO = 210;
  const IN_FROM = 200;
  const IN_TO = 290;
  const LAND = 'cubic-bezier(0, 0, .2, 1)';
  const reduced = () => !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return {
    arrive: (viewer) => {
      if (done) return;
      const n = viewer.state.cp.n;
      const painted = viewer.imageCache?.pageCanvases?.[n];
      const paint = painted ? Promise.race([painted, new Promise((r) => { setTimeout(r, 2500); })]) : Promise.resolve();
      if (!copy || !from || !cs) {
        paint.then(() => {
          if (done || !veil || reduced()) {
            finish();
            return;
          }
          const backing = veil;
          const gone = outgoing
            ? outgoing.animate([{ opacity: 1 }, { opacity: 0 }], { duration: OUT_TO - OUT_FROM, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' }).finished
            : Promise.resolve();
          gone.then(() => backing.animate([{ opacity: 1 }, { opacity: 0 }], { duration: outgoing ? IN_TO - IN_FROM : 180, easing: 'ease', fill: 'forwards' }).finished).then(finish, finish);
        }, finish);
        return;
      }
      const pageEl = viewer.pageContainerArr?.[n];
      const to = pageEl ? pageEl.getBoundingClientRect() : null;
      if (!to || !to.width) {
        finish();
        return;
      }
      // Cards show page 1, so when opening to a later page, animate the rendered target page from the release rect instead of flying the page-1 thumbnail.
      if (n > 0 && !reduced()) {
        const cover = copy;
        // A page that already shows a canvas takes off at once, because `paint` may be waiting on the render that replaces its stored raster.
        (pageEl?.querySelector(':scope > canvas') ? Promise.resolve() : paint).then(() => {
          if (done || !pageEl) return;
          const box = pageEl.getBoundingClientRect();
          const zoom = box.width / pageEl.offsetWidth;
          const fit = Math.min(from.width / box.width, from.height / box.height);
          const layer = pageEl.parentElement;
          if (outgoing && veil && layer) {
            // Because pageEl sits inside the viewer underneath veil, reparent outgoing behind pageEl in the same layer before removing veil.
            const at = veil.getBoundingClientRect();
            const origin = layer.getBoundingClientRect();
            const { scrollLeft, scrollTop } = outgoing;
            Object.assign(outgoing.style, {
              left: `${(at.left - origin.left) / zoom}px`, top: `${(at.top - origin.top) / zoom}px`, transformOrigin: '0 0', transform: `scale(${1 / zoom})`,
            });
            layer.insertBefore(outgoing, layer.firstChild);
            outgoing.scrollLeft = scrollLeft;
            outgoing.scrollTop = scrollTop;
            outgoing.animate([{ opacity: 1 }, { opacity: 1, offset: OUT_FROM / OUT_TO, easing: 'cubic-bezier(.4, 0, 1, 1)' }, { opacity: 0 }], { duration: OUT_TO, fill: 'forwards' });
          }
          veil?.remove();
          Object.assign(cover.style, {
            position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', clipPath: '', boxShadow: 'none', outline: '',
          });
          pageEl.appendChild(cover);
          cover.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90, fill: 'forwards' });
          for (const el of layer?.children ?? []) {
            if (el === pageEl || el === outgoing) continue;
            if (outgoing) el.animate([{ opacity: 0 }, { opacity: 0, offset: IN_FROM / IN_TO, easing: LAND }, { opacity: 1 }], { duration: IN_TO });
            else el.animate([{ opacity: 0 }, { opacity: 0, offset: 0.5, easing: 'ease-out' }, { opacity: 1 }], { duration: 240 });
          }
          pageEl.animate([
            { transform: `translate(${(from.left + from.width / 2 - box.left - box.width / 2) / zoom}px, ${(from.top + from.height / 2 - box.top - box.height / 2) / zoom}px) scale(${fit})` },
            { transform: 'none' },
          ], { duration: 240, easing: 'cubic-bezier(0, 0, .2, 1)' }).finished.then(finish, finish);
        }, finish);
        return;
      }
      const area = viewer.scrollContainer.getBoundingClientRect();
      const flight = reduced() ? null : copy.animate([
        {
          left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`, borderRadius: copy.style.borderRadius, clipPath: clipTo(from, area),
        },
        {
          left: `${to.left}px`, top: `${to.top}px`, width: `${to.width}px`, height: `${to.height}px`, borderRadius: '0px', clipPath: clipTo(to, area),
        },
      ], { duration: 240, easing: LAND, fill: 'forwards' });
      /** @type {?Animation} */
      let settle = null;
      if (flight && outgoing && veil) {
        // Clear the veil's opaque background so the new document's other pages can fade in underneath while outgoing fades out.
        veil.style.background = 'none';
        held = pageEl.animate([{ opacity: 0 }, { opacity: 0 }], { duration: IN_TO, fill: 'forwards' });
        for (const el of pageEl.parentElement?.children ?? []) {
          if (el !== pageEl) el.animate([{ opacity: 0 }, { opacity: 0, offset: IN_FROM / IN_TO, easing: LAND }, { opacity: 1 }], { duration: IN_TO });
        }
        outgoing.animate([{ opacity: 1 }, { opacity: 1, offset: OUT_FROM / OUT_TO, easing: 'cubic-bezier(.4, 0, 1, 1)' }, { opacity: 0 }], { duration: OUT_TO, fill: 'forwards' });
        // The viewer draws its pages with a 1px outline, so the copy brings one up before the page takes its place.
        settle = copy.animate([
          { boxShadow: copy.style.boxShadow, outlineColor: 'rgba(0, 0, 0, 0)', easing: LAND },
          { outlineColor: 'rgba(0, 0, 0, 0)', offset: IN_FROM / IN_TO },
          { boxShadow: '0 2px 8px rgba(0, 0, 0, .24)', offset: 240 / IN_TO },
          { boxShadow: '0 2px 8px rgba(0, 0, 0, 0)', outlineColor: 'rgba(0, 0, 0, 1)' },
        ], { duration: IN_TO, fill: 'forwards' });
      }
      Promise.all([(settle ?? flight)?.finished ?? Promise.resolve(), paint]).then(() => {
        requestAnimationFrame(finish);
      }, finish);
    },
    cancel: finish,
  };
};

/**
 * One library-style surface: the document library over its folder store, or that same surface over another store, such as a PDF portfolio's embedded files.
 * The folder connection, the resume record and the app-menu items exist only for the `'library'` kind.
 * @param {import('../basic-viewer/pdf-viewer.js').ScribePDFViewer} viewer
 * @param {LibraryInstanceOptions} opts
 * @returns {LibraryInstance}
 */
export function createLibraryInstance(viewer, opts) {
  addLibraryStyles();
  const isLibrary = opts.kind === 'library';
  const readOnly = !!opts.readOnly;
  const persistPrefs = !!opts.persistPrefs;
  const instanceId = ++instanceCounter;
  /** @param {?{libraryOwner?: number}} tab */
  const ownsTab = (tab) => !!tab && tab.libraryOwner === instanceId;

  const shell = /** @type {any} */ (window).electronAPI;
  const revealLabel = shell?.platform === 'darwin' ? 'Show in Finder' : shell?.platform === 'win32' ? 'Show in Explorer' : 'Show in file manager';
  // The desktop app's record must survive a relaunch, while each browser tab restores only the documents it had open.
  const resumeStorage = shell ? window.localStorage : window.sessionStorage;
  /** @type {?LibraryStore} */
  let store = null;
  /** @type {?import('./libraryStore.js').LibraryManifest} */
  let manifest = null;
  /**
   * Find the path of a tab's document in the manifest.
   * @param {?{libraryRelPath?: string, libraryHash?: string}} tab
   * @returns {string|undefined}
   */
  const tabRelPath = (tab) => {
    const relPath = tab?.libraryRelPath;
    const hash = tab?.libraryHash;
    if (!manifest || !hash || (relPath && manifest.docs[relPath])) return relPath;
    const { docs } = manifest;
    // A drag into a subfolder or a rename outside the app leaves the tab's own path stale.
    return Object.keys(docs).find((p) => docs[p].hash === hash) ?? relPath;
  };
  const engine = createSearchClient(opts.engineSettings || {});
  /** @type {'all' | 'names' | 'contents'} The sub-search bar's tab. */
  let searchTab = 'all';
  /**
   * Whether a search with no field filter reaches every folder.
   * When a field filter is active, `filterAllFolders` takes precedence.
   */
  let searchAllFolders = true;
  /**
   * State for live content search.
   * `held` keeps the last complete results on screen while an unfinished short word only has partial results.
   * `forced` holds a one- or two-letter query submitted with Enter instead of waiting.
   * `tiers` is undefined while the ranked pass is still running and null when no ranked results will arrive.
   */
  const contentSearch = {
    /** @type {?{text: string, reachKey: string}} */
    sent: null,
    /** @type {?string} */
    wanted: null,
    query: '',
    reachKey: '',
    /** @type {?import('./search/searchClient.js').SearchResponse} */
    response: null,
    /** @type {?import('./search/searchClient.js').SearchResponse|undefined} */
    tiers: null,
    /** @type {?string} */
    error: null,
    /** @type {?{query: string, response: import('./search/searchClient.js').SearchResponse, tiers: ?import('./search/searchClient.js').SearchResponse|undefined}} */
    held: null,
    /** @type {?string} */
    forced: null,
    paused: false,
    /** Whether the current query has run long enough to show the progress hairline. */
    slow: false,
    slowTimer: 0,
    pauseTimer: 0,
    /** @type {?Set<string>} Documents the displayed results are restricted to, or null when unrestricted. */
    allowed: null,
    /** Bumped when the answer on screen changes, so the list knows to rebuild. */
    version: 0,
    /**
     * Maximum character width of the Contents count shown for each query across both folder scopes.
     * Keeps the count slot wide enough for either scope.
     * @type {Map<string, number>}
     */
    countChars: new Map(),
  };
  /**
   * Current results shown by the search list.
   * Replaced whenever any field changes.
   * @type {?import('./libraryResultsView.js').SearchAnswer}
   */
  let searchAnswer = null;
  /** @type {?LibraryIngest} */
  let ingest = null;
  let visible = false;
  let sortMode = 'name';
  /** 1 or -1, relative to each key's ascending order. */
  let sortDir = 1;
  /** @type {'grid' | 'list' | 'compact'} */
  let viewMode = opts.viewDefault ?? 'grid';
  if (persistPrefs) {
    try {
      const storedView = window.localStorage.getItem(VIEW_STORAGE_KEY);
      if (storedView === 'list' || storedView === 'compact') viewMode = storedView;
    } catch { /* localStorage unavailable. */ }
  }
  /** Whether the browse views also list the folder's non-PDF files. */
  let showOthers = opts.showOthersDefault ?? false;
  if (persistPrefs) {
    try {
      showOthers = window.localStorage.getItem(OTHERS_STORAGE_KEY) === '1';
    } catch { /* localStorage unavailable. */ }
  }
  /**
   * User-chosen list column widths in px, keyed by column index, per form and view.
   * A `room` key holds the available width when column 0 was sized.
   * @type {Record<string, Record<string, number>>}
   */
  const colChosen = {
    list: {}, compact: {}, 'column-list': {}, 'column-compact': {},
  };
  /** @type {{list: Set<number>, compact: Set<number>}} Columns hidden through the header menu, by index, per view. */
  const colUserHidden = { list: new Set(), compact: new Set() };
  if (persistPrefs) {
    try {
      const stored = JSON.parse(window.localStorage.getItem(COLS_STORAGE_KEY) || '{}');
      for (const key of Object.keys(colChosen)) {
        const entry = stored[key];
        if (!entry || Array.isArray(entry) || typeof entry !== 'object') continue;
        for (const [k, v] of Object.entries(entry)) if (Number.isFinite(v) && v > 0) colChosen[key][k] = Math.round(v);
      }
      for (const view of /** @type {Array<'list' | 'compact'>} */ (['list', 'compact'])) {
        const hidden = stored.hidden?.[view];
        if (!Array.isArray(hidden)) continue;
        for (const j of hidden) if (Number.isInteger(j) && j > 0 && j < LIST_COLUMNS[view].length) colUserHidden[view].add(j);
      }
    } catch { /* localStorage unavailable, or the stored value is not JSON. */ }
  }
  /** The key under which the current form and view keep their chosen column widths. */
  const colKey = () => (form === 'column' ? `column-${viewMode}` : viewMode);
  const saveCols = () => {
    if (!persistPrefs) return;
    try {
      const hidden = { list: [...colUserHidden.list], compact: [...colUserHidden.compact] };
      window.localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify({ ...colChosen, hidden }));
    } catch { /* localStorage unavailable. */ }
  };
  let colDragActive = false;
  let colRenderPending = false;
  let colSuppressClickUntil = 0;
  /** @type {?ResizeObserver} Repaints the list columns when the panel around them changes width. */
  let colsObserver = null;
  let colProjectRaf = 0;
  let filterText = '';
  /** Directory shown while browsing, relative to the document library root; '' is the root itself. */
  let currentDir = '';
  /** Whether a live search is active. */
  const searching = () => !!filterText.trim() && !!store && !!manifest && !storageOpen;
  /**
   * @param {string} relPath
   */
  const browseListed = (relPath) => {
    const filter = filterText.trim().toLowerCase();
    if (filter && !relPath.toLowerCase().includes(filter)) return false;
    if (fieldFiltersOn()) return inReach(relPath) && passesFilters(relPath);
    if (groupField) return inReach(relPath);
    if (filter) return inReach(relPath);
    return relPath.slice(0, Math.max(0, relPath.lastIndexOf('/'))) === currentDir;
  };
  /** @type {Map<string, Set<string>>} The values a field filter keeps, by field key. */
  const fieldFilters = new Map();
  /** Whether a field filter inside a subfolder reaches every folder. */
  let filterAllFolders = false;
  /** @type {?string} The field whose values head the list's groups. */
  let groupField = null;
  /** @type {Set<string>} The group headings folded shut. */
  const foldedGroups = new Set();
  /** @typedef {import('./libraryStore.js').LibraryDocEntry} LibraryDocEntry */
  /**
   * The documents under one value of the field the list is grouped by.
   * @typedef {{key: string, label: string, docs: Array<[string, LibraryDocEntry]>}} ListGroup
   */
  /** @type {?ListGroup[]} The groups the list shows. */
  let listGroups = null;
  /** The fields a list can be narrowed or grouped by. */
  const filterFields = () => (store?.details?.fields ?? []).filter((f) => FILTER_KINDS.has(f.kind));
  const fieldFiltersOn = () => fieldFilters.size > 0;
  /**
   * A document's values of a field, as the filters and the headings use them.
   * @param {string} relPath
   * @param {import('../../js/docDetails.js').DetailField} field
   * @returns {string[]}
   */
  const fieldValuesOf = (relPath, field) => {
    const raw = store?.details?.record(relPath)?.[field.key];
    // Another program may have written a value that does not fit the field's kind.
    if (isBlankValue(raw) || fieldValueProblem(field, raw) !== null) return [];
    /** @type {string[]} */
    let values;
    if (field.kind === 'names') values = /** @type {import('../../js/docDetails.js').DetailName[]} */ (raw).map((n) => formatName(n));
    else if (field.kind === 'date') values = [String(raw).slice(0, 4)];
    else if (field.kind === 'bool') values = [raw ? 'Yes' : 'No'];
    else values = (Array.isArray(raw) ? raw : [raw]).map(String);
    // Stored choices and formatted names can repeat within a record, which would double-count the document and duplicate its keyed group row.
    return [...new Set(values)];
  };
  /**
   * Whether a document passes every field filter, or every one but `except`'s.
   * @param {string} relPath
   * @param {?string} [except]
   */
  const passesFilters = (relPath, except = null) => {
    const fields = store?.details?.fields ?? [];
    for (const [key, want] of fieldFilters) {
      if (key === except) continue;
      const field = fields.find((f) => f.key === key);
      if (!field) continue;
      const values = fieldValuesOf(relPath, field);
      if (!(values.length ? values.some((v) => want.has(v)) : want.has(NO_VALUE))) return false;
    }
    return true;
  };
  /** Whether the search or a field filter reaches every folder, rather than the open subfolder and the folders inside it. */
  const reachAll = () => (fieldFiltersOn() ? filterAllFolders : searching() && searchAllFolders);
  /**
   * Whether the search, a field filter or a grouping reaches a document.
   * @param {string} relPath
   */
  const inReach = (relPath) => reachAll() || !currentDir || relPath.startsWith(`${currentDir}/`);
  /** @param {import('../../js/docDetails.js').DetailField} field @param {string} value */
  const valueLabel = (field, value) => (value === NO_VALUE ? `No ${field.label === field.label.toUpperCase() ? field.label : field.label.toLowerCase()}` : value);
  /** Human-readable summary of the active field filters. */
  const filterSummary = () => filterFields().filter((f) => fieldFilters.has(f.key)).map((f) => [...fieldFilters.get(f.key) ?? []].map((v) => valueLabel(f, v)).join(' or ')).join(' · ');
  /**
   * Sort a field's values for menus and group headings.
   * @param {import('../../js/docDetails.js').DetailField} field
   * @param {string[]} values
   * @param {?Map<string, number>} [counts] - More documents first, for the fields with no order of their own.
   */
  const orderValues = (field, values, counts = null) => [...values].sort((a, b) => {
    if (counts && field.kind !== 'choice' && field.kind !== 'date') {
      const d = (counts.get(b) ?? 0) - (counts.get(a) ?? 0);
      if (d) return d;
    }
    if (field.kind === 'choice' && field.choices) {
      const ia = field.choices.indexOf(a);
      const ib = field.choices.indexOf(b);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib);
    }
    if (field.kind === 'date') return b.localeCompare(a);
    return a.localeCompare(b, undefined, { numeric: true });
  });
  /**
   * How many documents in reach hold each value of a field under the other fields' filters, and how many hold none.
   * @param {import('../../js/docDetails.js').DetailField} field
   */
  const valueCounts = (field) => {
    /** @type {Map<string, number>} */
    const counts = new Map();
    let none = 0;
    for (const relPath of Object.keys(manifest?.docs ?? {})) {
      if (!inReach(relPath) || !passesFilters(relPath, field.key)) continue;
      const values = fieldValuesOf(relPath, field);
      if (!values.length) none++;
      for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    for (const v of fieldFilters.get(field.key) ?? []) if (v !== NO_VALUE && !counts.has(v)) counts.set(v, 0);
    return { counts, none };
  };
  /** The documents in reach that the field filters let through. */
  const allowedPaths = () => new Set(Object.keys(manifest?.docs ?? {}).filter((p) => inReach(p) && passesFilters(p)));
  /** Document paths allowed by active field filters or subfolder search scope, or null when unrestricted. */
  const narrowedPaths = () => (fieldFiltersOn() || (searching() && !!currentDir && !reachAll()) ? allowedPaths() : null);
  /** Serialized filter and grouping state. */
  const filterKey = () => JSON.stringify([[...fieldFilters].map(([k, v]) => [k, [...v]]), filterAllFolders, groupField, [...foldedGroups]]);
  const sessions = new DocSessions();
  /** @type {?number} */
  let manifestTimer = null;
  let destroyed = false;
  /** Whether shell teardown has started. */
  let tearingDown = false;
  /**
   * The open-tab record loaded from resume storage.
   * Each tab's `view` stores `TabView` page-pixel coordinates (`y` and optional `x`), manual `zoom`, and `fit` mode.
   * Top-level `view` stays null for compatibility with older app versions that read active-tab zoom and scroll offsets from it.
   * @type {?{v: number, folder: string, tabs: Array<{hash: string, relPath: string, page: number, preview?: boolean,
   *   view?: {y: number, zoom?: number, x?: number, fit?: string}}>, active: number, view: null, lib: number}}
   */
  let resumeRecord = null;
  if (isLibrary && !shell?.freshWindow) {
    try {
      const rawResume = resumeStorage.getItem(RESUME_STORAGE_KEY);
      const parsedResume = rawResume ? JSON.parse(rawResume) : null;
      if (parsedResume?.v === 2 && Array.isArray(parsedResume.tabs)) resumeRecord = parsedResume;
    } catch { /* Storage unavailable, or the record is not JSON. */ }
  }
  /** Set while `openLibrary` is reopening recorded tabs, so interim writes cannot clobber the record mid-restore. */
  let restoringTabs = false;
  /** Set while `openLibrary` reopens recorded document tabs so `columnForm()` is true before the first tab opens. */
  let restoringDocs = false;
  /**
   * Whether the record reopens into a document view rather than the document library.
   * The drop zone is hidden here rather than in the boot below, so the placeholder never flashes before the restored document paints.
   */
  const viewerRestorePending = !!(resumeRecord && resumeRecord.tabs.length && !resumeRecord.lib);
  if (viewerRestorePending && viewer.dropZone) viewer.dropZone.style.display = 'none';
  /**
   * A folder create or rename in flight.
   * Refresh scans, new drags, and further folder operations wait for it.
   */
  let fsOpBusy = false;
  /** Set while a folder-rename editor is mounted, so a second editor cannot open over it. */
  let renameEditing = false;
  /** @type {Set<string>} Selected cards, keyed by manifest path so a doc's Recent-strip duplicate highlights too. */
  const selectedPaths = new Set();
  /** The paths of the documents on screen. */
  const showingPaths = new Set();
  /** @type {?string} Pivot card for Shift ranges. */
  let selAnchor = null;
  let storageOpen = false;
  /** @type {?{previews: number, index: number, searchAndCovers: number, notes: number, details: number}} */
  let storageSizes = null;
  /** @type {?{files: number, edited: number, recognized: number, details: number, detailsFile: boolean, unknown: boolean}} */
  let storageWork = null;
  /** @type {?Awaited<ReturnType<typeof LibraryStore.inventory>>} */
  let storageInventory = null;
  /** Counts of documents in the open root folder with recoverable saved work (`n`) and details in each other folder, keyed by folder id. @type {Map<string, {n: number, details: number}>} */
  let storageRecoverable = new Map();
  /** Whether the browser has agreed to keep this site's storage, or null while unknown. @type {?boolean} */
  let storagePersisted = null;
  /** Whether the sheet's list of other folders is open. */
  let storageOthersOpen = false;
  /** Measurements that landed since the sheet was last drawn. @type {Set<'sizes'|'work'|'others'>} */
  const storageFresh = new Set();
  /** The mounted Library Storage sheet. @type {?{el: HTMLElement, store: LibraryStore, fill: () => void}} */
  let storageSheet = null;
  /** The sheet's rows whose action is running. @type {Set<'previews'|'index'|'notes'|'details'|'all'>} */
  const storageBusy = new Set();
  /** Set while the folder's data is being deleted, so closing the folder does not write it back. */
  let discardOnClose = false;

  // --- DOM scaffold -------------------------------------------------------

  let dirHistory = [''];
  let dirHistAt = 0;
  const surface = document.createElement('div');
  surface.className = 'scribe-library-surface';
  surface.style.display = 'none';

  const navPair = document.createElement('span');
  navPair.className = 'scribe-library-navs';
  const backBtn = document.createElement('button');
  backBtn.className = 'scribe-library-hicon scribe-library-nav';
  backBtn.innerHTML = slotIcon('back22');
  backBtn.title = `Back (${shortcutLabel('[')})`;
  backBtn.setAttribute('aria-label', 'Back');
  backBtn.disabled = true;
  const fwdBtn = document.createElement('button');
  fwdBtn.className = 'scribe-library-hicon scribe-library-nav';
  fwdBtn.innerHTML = slotIcon('forward22');
  fwdBtn.title = `Forward (${shortcutLabel(']')})`;
  fwdBtn.setAttribute('aria-label', 'Forward');
  fwdBtn.disabled = true;
  navPair.append(backBtn, fwdBtn);
  const titleWrap = document.createElement('span');
  titleWrap.className = 'scribe-library-sort scribe-library-title';
  const titleName = document.createElement('span');
  titleName.className = 'scribe-library-title-name';
  titleName.textContent = opts.name;
  titleName.setAttribute('aria-haspopup', 'menu');
  const titleMenu = document.createElement('div');
  titleMenu.className = 'scribe-library-menu scribe-library-title-menu';
  titleMenu.setAttribute('role', 'menu');
  titleMenu.style.display = 'none';
  titleWrap.append(titleName, titleMenu);
  const pathBar = document.createElement('div');
  pathBar.className = 'scribe-library-pathbar';
  pathBar.hidden = true;

  const searchField = document.createElement('span');
  searchField.className = 'scribe-library-field';
  searchField.innerHTML = FIELD_SEARCH_SVG;
  const searchInput = document.createElement('input');
  searchInput.className = 'scribe-library-search';
  searchInput.type = 'text';
  searchInput.placeholder = 'Search or filter by name';
  searchInput.setAttribute('aria-label', 'Search documents');
  searchField.appendChild(searchInput);
  const clearBtn = document.createElement('button');
  clearBtn.className = 'scribe-library-clear';
  clearBtn.setAttribute('aria-label', 'Clear');
  clearBtn.innerHTML = FIELD_CLEAR_SVG;
  searchField.appendChild(clearBtn);
  const textMeasure = /** @type {CanvasRenderingContext2D} */ (document.createElement('canvas').getContext('2d'));
  /**
   * @param {string} text
   * @param {number} maxPx
   * @param {string} font
   */
  const midTrunc = (text, maxPx, font) => {
    textMeasure.font = font;
    if (textMeasure.measureText(text).width <= maxPx) return text;
    const cut = (/** @type {number} */ keep) => `${text.slice(0, Math.ceil(keep / 2))}…${keep > 1 ? text.slice(-Math.floor(keep / 2)) : ''}`;
    let lo = 0;
    let hi = text.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (textMeasure.measureText(cut(mid)).width <= maxPx) lo = mid;
      else hi = mid - 1;
    }
    return cut(lo);
  };
  /** @param {HTMLElement} el */
  const fontOf = (el) => {
    const style = getComputedStyle(el);
    return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  };
  const viewSeg = document.createElement('span');
  viewSeg.className = 'scribe-library-seg';
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'View');
  const gridViewBtn = document.createElement('button');
  gridViewBtn.innerHTML = VIEW_GRID_SVG;
  gridViewBtn.title = 'Grid';
  gridViewBtn.setAttribute('aria-label', 'Grid view');
  const listViewBtn = document.createElement('button');
  listViewBtn.innerHTML = VIEW_LIST_SVG;
  listViewBtn.title = 'List';
  listViewBtn.setAttribute('aria-label', 'List view');
  const compactViewBtn = document.createElement('button');
  compactViewBtn.innerHTML = VIEW_COMPACT_SVG;
  compactViewBtn.title = 'Compact';
  compactViewBtn.setAttribute('aria-label', 'Compact list view');
  viewSeg.appendChild(gridViewBtn);
  viewSeg.appendChild(listViewBtn);
  viewSeg.appendChild(compactViewBtn);

  const sortWrap = document.createElement('span');
  sortWrap.className = 'scribe-library-sort';
  const sortBtn = document.createElement('button');
  sortBtn.className = 'scribe-library-hbtn';
  // Every mode's label is stacked invisibly under the current one, so the button keeps the widest label's footprint and the bar never shifts when the sort mode changes.
  sortBtn.innerHTML = `${SORT_SVG}<span class="scribe-library-sort-lbl"><span class="cur">Name</span>`
    + '<span class="ghost" aria-hidden="true">Name</span><span class="ghost" aria-hidden="true">Date added</span>'
    + '<span class="ghost" aria-hidden="true">Last opened</span><span class="ghost" aria-hidden="true">Pages</span>'
    + `<span class="ghost" aria-hidden="true">Size</span><span class="ghost" aria-hidden="true">Custom</span></span>${CHEVRON_SVG}`;
  sortBtn.title = 'Sort';
  sortBtn.setAttribute('aria-label', 'Sort');
  sortBtn.setAttribute('aria-haspopup', 'menu');
  const sortLabelElem = /** @type {HTMLElement} */ (sortBtn.querySelector('.cur'));
  const sortMenu = document.createElement('div');
  sortMenu.className = 'scribe-library-menu';
  sortMenu.setAttribute('role', 'menu');
  sortMenu.style.display = 'none';
  /** @type {HTMLElement[]} */
  const sortItems = [];
  for (const [mode, label] of [['name', 'Name'], ['added', 'Date added'], ['opened', 'Last opened'], ['size', 'Size'], ['custom', 'Custom']]) {
    const item = document.createElement('div');
    item.className = 'scribe-library-menu-item';
    item.setAttribute('role', 'menuitemradio');
    item.dataset.mode = mode;
    item.innerHTML = `${MENU_CHECK_SVG}${label}`;
    sortMenu.appendChild(item);
    sortItems.push(item);
  }
  const groupSection = document.createElement('div');
  groupSection.className = 'scribe-library-group-section';
  sortMenu.appendChild(groupSection);
  const sortMenuSep = document.createElement('div');
  sortMenuSep.className = 'scribe-library-menu-sep';
  sortMenu.appendChild(sortMenuSep);
  const othersItem = document.createElement('div');
  othersItem.className = 'scribe-library-menu-item';
  othersItem.setAttribute('role', 'menuitemcheckbox');
  othersItem.innerHTML = `${MENU_CHECK_SVG}Show other files`;
  sortMenu.appendChild(othersItem);
  sortWrap.appendChild(sortBtn);
  sortWrap.appendChild(sortMenu);

  const newSep = document.createElement('span');
  newSep.className = 'vertical-separator';

  const newWrap = document.createElement('span');
  newWrap.className = 'scribe-library-sort scribe-library-new';
  const newBtn = document.createElement('button');
  newBtn.className = 'scribe-library-hbtn';
  newBtn.innerHTML = `${PLUS_SVG}<span class="scribe-library-add-lbl">New</span>${CHEVRON_SVG}`;
  newBtn.title = 'New';
  newBtn.setAttribute('aria-label', 'New');
  newBtn.setAttribute('aria-haspopup', 'menu');
  const newMenu = document.createElement('div');
  newMenu.className = 'scribe-library-menu scribe-library-new-menu';
  newMenu.setAttribute('role', 'menu');
  newMenu.style.display = 'none';
  const newFolderItem = document.createElement('div');
  newFolderItem.className = 'scribe-library-menu-item';
  newFolderItem.setAttribute('role', 'menuitem');
  newFolderItem.innerHTML = MENU_FOLDER_PLUS_SVG;
  newFolderItem.appendChild(document.createTextNode('New folder'));
  newMenu.appendChild(newFolderItem);
  const newPdfItem = document.createElement('div');
  newPdfItem.className = 'scribe-library-menu-item';
  newPdfItem.setAttribute('role', 'menuitem');
  newPdfItem.innerHTML = MENU_PAGE_SVG;
  newPdfItem.appendChild(document.createTextNode('New PDF'));
  newMenu.appendChild(newPdfItem);
  const newPdfFromFilesItem = document.createElement('div');
  newPdfFromFilesItem.className = 'scribe-library-menu-item';
  newPdfFromFilesItem.setAttribute('role', 'menuitem');
  newPdfFromFilesItem.innerHTML = MENU_PAGES_SVG;
  newPdfFromFilesItem.appendChild(document.createTextNode('New PDF from files…'));
  newMenu.appendChild(newPdfFromFilesItem);
  const newMenuSep = document.createElement('div');
  newMenuSep.className = 'scribe-library-menu-sep';
  newMenu.appendChild(newMenuSep);
  const addPdfsItem = document.createElement('div');
  addPdfsItem.className = 'scribe-library-menu-item';
  addPdfsItem.setAttribute('role', 'menuitem');
  addPdfsItem.innerHTML = MENU_IMPORT_SVG;
  addPdfsItem.appendChild(document.createTextNode('Add PDFs…'));
  newMenu.appendChild(addPdfsItem);
  newWrap.appendChild(newBtn);
  newWrap.appendChild(newMenu);

  const refreshBtn = document.createElement('button');
  refreshBtn.className = 'scribe-library-hicon';
  refreshBtn.innerHTML = slotIcon('refresh22');
  refreshBtn.title = 'Re-scan the folder for new, changed, or removed files';
  refreshBtn.setAttribute('aria-label', 'Refresh folder');

  const findBtn = document.createElement('button');
  findBtn.className = 'scribe-library-hicon scribe-library-find';
  findBtn.innerHTML = slotIcon('search22');
  findBtn.title = 'Search or filter by name';
  findBtn.setAttribute('aria-label', 'Search or filter by name');
  findBtn.hidden = true;
  const moreWrap = document.createElement('span');
  moreWrap.className = 'scribe-library-sort scribe-library-more';
  moreWrap.hidden = true;
  const moreBtn = document.createElement('button');
  moreBtn.className = 'scribe-library-hicon';
  moreBtn.innerHTML = slotIcon('more22');
  moreBtn.title = 'More';
  moreBtn.setAttribute('aria-label', 'More controls');
  moreBtn.setAttribute('aria-haspopup', 'menu');
  const moreMenu = document.createElement('div');
  moreMenu.className = 'scribe-library-menu scribe-library-more-menu';
  moreMenu.setAttribute('role', 'menu');
  moreMenu.style.display = 'none';
  moreWrap.appendChild(moreBtn);
  moreWrap.appendChild(moreMenu);

  const filterWrap = document.createElement('span');
  filterWrap.className = 'scribe-library-sort scribe-library-filter';
  const filterBtn = document.createElement('button');
  filterBtn.className = 'scribe-library-hicon scribe-library-filter-btn';
  filterBtn.innerHTML = slotIcon('filter22');
  filterBtn.title = 'Filter';
  filterBtn.setAttribute('aria-label', 'Filter');
  filterBtn.setAttribute('aria-haspopup', 'menu');
  filterBtn.hidden = true;
  const filterMenu = document.createElement('div');
  filterMenu.className = 'scribe-library-menu scribe-library-filter-menu';
  filterMenu.setAttribute('role', 'menu');
  filterMenu.style.display = 'none';
  filterWrap.append(filterBtn, filterMenu);
  const filterLine = document.createElement('div');
  filterLine.className = 'scribe-library-filter-line';
  filterLine.hidden = true;
  const filterLineMain = document.createElement('button');
  filterLineMain.type = 'button';
  filterLineMain.className = 'scribe-library-filter-main';
  filterLineMain.setAttribute('aria-haspopup', 'menu');
  filterLineMain.innerHTML = slotIcon('filter16');
  const filterLineText = document.createElement('span');
  filterLineText.className = 't';
  filterLineMain.appendChild(filterLineText);
  filterLineMain.insertAdjacentHTML('beforeend', slotIcon('chevron12'));
  const filterLineCount = document.createElement('span');
  filterLineCount.className = 'n';
  const filterLineClear = document.createElement('button');
  filterLineClear.type = 'button';
  filterLineClear.className = 'scribe-library-filter-clear';
  filterLineClear.innerHTML = slotIcon('close16');
  filterLineClear.title = 'Clear filters';
  filterLineClear.setAttribute('aria-label', 'Clear filters');
  filterLine.append(filterLineMain, filterLineCount, filterLineClear);
  const reachWrap = document.createElement('span');
  reachWrap.className = 'scribe-library-reach-wrap';
  const reachKeyline = document.createElement('i');
  reachKeyline.className = 'keyline';
  const reachBtn = document.createElement('button');
  reachBtn.type = 'button';
  reachBtn.className = 'scribe-library-reach';
  reachBtn.innerHTML = `<span class="ic"><span class="cur">${slotIcon('books16')}</span><span class="alt" aria-hidden="true">${slotIcon('folderOpen16')}</span></span>`
    + '<span class="word"><span class="cur">All</span><span class="alt" aria-hidden="true">Here</span></span>';
  reachWrap.append(reachKeyline, reachBtn);
  const reachIcon = /** @type {HTMLElement} */ (reachBtn.querySelector('.ic .cur'));
  const reachIconAlt = /** @type {HTMLElement} */ (reachBtn.querySelector('.ic .alt'));
  const reachWord = /** @type {HTMLElement} */ (reachBtn.querySelector('.word .cur'));
  const reachWordAlt = /** @type {HTMLElement} */ (reachBtn.querySelector('.word .alt'));
  const subBar = document.createElement('div');
  subBar.className = 'scribe-library-subbar';
  subBar.setAttribute('role', 'group');
  subBar.setAttribute('aria-label', 'What the search lists');
  subBar.hidden = true;
  const subTabs = document.createElement('div');
  subTabs.className = 'tabs';
  /**
   * @param {'all' | 'names' | 'contents'} tab
   * @param {string} label
   */
  const tabButton = (tab, label) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tab';
    button.dataset.tab = tab;
    const count = tab === 'all' ? '' : '<span class="cnt"><span class="n"></span><span class="pad" aria-hidden="true"></span><span class="pad" aria-hidden="true"><kbd>↵</kbd></span></span>';
    button.innerHTML = `<span class="lbl" data-txt="${label}"><span>${label}</span></span>${count}`;
    subTabs.appendChild(button);
    return button;
  };
  const tabButtons = { all: tabButton('all', 'All'), names: tabButton('names', 'Names'), contents: tabButton('contents', 'Contents') };
  const namesCount = /** @type {HTMLElement} */ (tabButtons.names.querySelector('.n'));
  const namesPad = /** @type {HTMLElement} */ (tabButtons.names.querySelector('.pad'));
  const contentsCount = /** @type {HTMLElement} */ (tabButtons.contents.querySelector('.n'));
  const contentsPad = /** @type {HTMLElement} */ (tabButtons.contents.querySelector('.pad'));
  const subHair = document.createElement('i');
  subHair.className = 'hair';
  subBar.append(subTabs, subHair);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.accept = 'application/pdf,.pdf';
  fileInput.style.display = 'none';

  const newPdfInput = document.createElement('input');
  newPdfInput.type = 'file';
  newPdfInput.multiple = true;
  newPdfInput.accept = ['application/pdf', '.pdf', ...IMAGE_MIME_TYPES, ...IMAGE_EXTENSIONS.map((ext) => `.${ext}`)].join(',');
  newPdfInput.style.display = 'none';

  const jobElem = document.createElement('span');
  jobElem.className = 'scribe-library-job';
  jobElem.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle class="trk" cx="8" cy="8" r="6"/><circle class="arc" cx="8" cy="8" r="6" pathLength="100"/></svg><b></b>';
  const jobCount = /** @type {HTMLElement} */ (jobElem.querySelector('b'));
  /** Action button in the path bar's job strip. */
  const jobBtn = document.createElement('button');
  jobBtn.type = 'button';
  jobBtn.className = 'scribe-library-job-btn';
  const jobHair = document.createElement('i');
  jobHair.className = 'scribe-library-job-hair';
  const jobRing = /** @type {SVGElement} */ (jobElem.querySelector('svg'));
  const jobArc = /** @type {SVGElement} */ (jobElem.querySelector('.arc'));
  /** @type {?Animation} */
  let ringTurn = null;
  let ringCoasting = false;
  const ringStill = window.matchMedia('(prefers-reduced-motion: reduce)');
  /** The ring's rotation now, in degrees. */
  const ringAngle = () => {
    const m = getComputedStyle(jobRing).transform.match(/matrix\(([^)]+)\)/);
    if (!m) return -90;
    const [a, b] = m[1].split(',').map(Number);
    return (Math.atan2(b, a) * 180) / Math.PI;
  };
  /**
   * Spin the job ring continuously, or coast it to rest at the top.
   * @param {boolean} on
   */
  const spinRing = (on) => {
    if (ringStill.matches) return;
    if (on === (!!ringTurn && !ringCoasting)) return;
    const from = ringAngle();
    ringTurn?.cancel();
    if (on) {
      ringTurn = jobRing.animate([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${from + 360}deg)` }], { duration: 1000, iterations: Infinity });
      ringCoasting = false;
      return;
    }
    const rest = (((-90 - from) % 360) + 360) % 360;
    // 1.84 is the initial slope (0.46 / 0.25) of the cubic-bezier easing, matching the coast's starting speed to the 1000 ms spin.
    ringTurn = jobRing.animate([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${from + rest}deg)` }], { duration: (1.84 * 1000 * rest) / 360, easing: 'cubic-bezier(.25, .46, .45, .94)' });
    ringCoasting = true;
    ringTurn.onfinish = () => { ringTurn = null; ringCoasting = false; };
  };

  const body = document.createElement('div');
  body.className = 'scribe-library-body';
  /** Status banner prompting the user to recognize documents left unrecognized by automatic recognition. */
  const backlogStrip = document.createElement('div');
  backlogStrip.className = 'scribe-library-backlog';
  backlogStrip.setAttribute('role', 'status');
  const backlogText = document.createElement('span');
  const backlogActs = document.createElement('span');
  backlogActs.className = 'acts';
  const backlogGo = document.createElement('button');
  backlogGo.type = 'button';
  backlogGo.textContent = 'Recognize';
  const backlogNo = document.createElement('button');
  backlogNo.type = 'button';
  backlogNo.className = 'no';
  backlogNo.textContent = 'Not now';
  backlogActs.append(backlogGo, backlogNo);
  backlogStrip.append(backlogText, backlogActs);
  // macOS selects the word under a right-click before `contextmenu` fires, so whether the user had selected text is read at the press.
  let backlogSelectedAtPress = false;
  backlogStrip.addEventListener('pointerdown', () => { backlogSelectedAtPress = window.getSelection()?.isCollapsed === false; });

  /** @type {?HTMLElement} */
  let barTitle = null;
  /** @type {?HTMLElement} */
  let barControls = null;
  if (viewer.toolbarElem) {
    barTitle = document.createElement('span');
    barTitle.className = 'scribe-library-bar-title';
    barTitle.style.display = 'none';
    barTitle.append(navPair, titleWrap);
    // Placed after the app menu so the zone's last child stays visible, which is what the bar's overflow measurement reads.
    // A phone-layout boot re-homes the app menu into the dock, so only anchor on it while it is still in the start zone.
    const menuInBar = viewer._appMenu && viewer._appMenu.menuWrap.parentElement === viewer.toolbarElemStart;
    viewer.toolbarElemStart.insertBefore(barTitle, menuInBar ? viewer._appMenu.menuWrap.nextSibling : viewer.toolbarElemStart.firstChild);
    barControls = document.createElement('span');
    barControls.className = 'scribe-library-bar-controls';
    barControls.style.display = 'none';
    barControls.append(findBtn, moreWrap);
    // A desktop shell's window controls stay the end zone's last element, so the document library bar mounts before them.
    viewer.toolbarElemEnd.insertBefore(barControls, viewer.toolbarElemEnd.querySelector('.scribe-shell-corner'));
  }
  let detailsOpen = false;
  if (persistPrefs) {
    try {
      detailsOpen = window.localStorage.getItem(DETAILS_STORAGE_KEY) === '1';
    } catch { /* localStorage unavailable. */ }
  }
  const detailsSection = createDetailsSection({
    menuHost: viewer.pdfViewerElem,
    checkSvg: MENU_CHECK_SVG,
    readOnly,
    open: detailsOpen,
    onToggle: (open) => {
      if (!persistPrefs) return;
      try {
        window.localStorage.setItem(DETAILS_STORAGE_KEY, open ? '1' : '0');
      } catch { /* localStorage unavailable. */ }
    },
    shown: () => !!store?.details && !!manifest && !storageOpen,
    landing: () => form === 'full',
    getDetails: () => store?.details ?? null,
    getDocs: () => {
      if (!manifest) return [];
      const { docs } = manifest;
      const picked = [...selectedPaths].filter((p) => docs[p]);
      const tab = viewer._tabs[viewer._activeTab];
      const front = ownsTab(tab) && tab.libraryRelPath && docs[tab.libraryRelPath] ? [tab.libraryRelPath] : [];
      return (picked.length ? picked : front).map((relPath) => ({ relPath, entry: docs[relPath] }));
    },
    inManifest: (relPath) => !!manifest?.docs[relPath],
    ensureWritable: async () => !store?.notesBeside || store.ensureWritable(),
    rootName: () => store?.root.name ?? '',
    fmtBytes,
    showToast: (message) => viewer._showToast(message),
  });
  surface.append(fileInput, newPdfInput, subBar, body, detailsSection.elem, pathBar);
  viewer.pdfViewerElem.appendChild(surface);
  const finderBar = barControls && viewer.toolbarElem ? createFinderBar({
    bar: viewer.toolbarElem,
    controls: barControls,
    surface,
    title: titleName,
    field: searchField,
    input: searchInput,
    clear: clearBtn,
    find: findBtn,
    filter: filterWrap,
    filterShown: () => !filterBtn.hidden,
    view: viewSeg,
    sort: sortWrap,
    separator: newSep,
    add: newWrap,
    refresh: refreshBtn,
    more: moreWrap,
    moreAlways: isLibrary,
    fontOf,
    truncate: midTrunc,
    onFold: (state) => Object.assign(folded, state),
  }) : null;

  /** @type {?HTMLDivElement} A portfolio's pinned tab in the strip. */
  let homeTab = null;
  if (!isLibrary) {
    homeTab = document.createElement('div');
    homeTab.className = 'scribe-tab pinned';
    homeTab.title = opts.name;
    homeTab.innerHTML = `<span class="scribe-tab-icon">${opts.glyph}</span><span class="scribe-tab-name"></span>`;
    /** @type {HTMLElement} */ (homeTab.querySelector('.scribe-tab-name')).textContent = opts.name;
    if (opts.onClose) {
      const close = document.createElement('span');
      close.className = 'scribe-tab-close';
      close.textContent = '×';
      close.role = 'button';
      close.ariaLabel = `Close ${opts.name}`;
      // Stopped so closing never also selects the tab.
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        opts.onClose?.();
      });
      homeTab.appendChild(close);
    }
    homeTab.addEventListener('click', () => {
      if (!visible) activate();
    });
    if (viewer._tabStrip) {
      viewer._tabStrip.addPinnedTab(homeTab);
      viewer._renderTabs();
    }
  }

  // --- The forms ---------------------------------------------------------

  /** @type {Array<{el: HTMLElement, display: string}>} */
  let hiddenBarElems = [];
  let barSwapped = false;
  let priorEndZoneFlex = '';
  /** @type {'full'|'column'} */
  let form = 'full';
  /** @type {?('bar'|'col')} Whether the shared controls are mounted in the toolbar or the column header, or null before initialization. */
  let controlsIn = null;
  /** Whether entering the phone UI hid an open side column. */
  let columnHidByPhone = false;
  let columnOpen = true;
  let columnW = COLUMN_DEFAULT_W;
  if (persistPrefs) {
    try {
      const stored = parseInt(window.localStorage.getItem(COLUMN_STORAGE_KEY) || '', 10);
      if (stored >= COLUMN_MIN_W && stored <= COLUMN_MAX_W) columnW = stored;
    } catch { /* localStorage unavailable. */ }
  }
  const saveColumnW = () => {
    if (!persistPrefs) return;
    try {
      window.localStorage.setItem(COLUMN_STORAGE_KEY, String(columnW));
    } catch { /* localStorage unavailable. */ }
  };
  /** The widest the folder column may be in this viewer. */
  const columnMax = () => Math.max(COLUMN_MIN_W, Math.min(COLUMN_MAX_W, Math.round(viewer.pdfViewerElem.clientWidth * COLUMN_MAX_SHARE)));
  /** The folder column's width on screen. */
  const columnShown = () => Math.min(columnW, columnMax());
  /** Whether an open document calls for the column. */
  const columnForm = () => isLibrary && !viewer._phoneUi && (viewer._tabs.length > 0 || restoringDocs);
  /** Whether the column can show. */
  const columnReady = () => columnForm() && !!store && !!manifest;

  const colHead = document.createElement('div');
  colHead.className = 'scribe-library-colhead';
  colHead.hidden = true;
  const colTitle = document.createElement('div');
  colTitle.className = 'scribe-library-coltitle';
  const colBar = document.createElement('div');
  colBar.className = 'scribe-library-colbar';
  colHead.append(colTitle, colBar);
  const colUpBtn = document.createElement('button');
  colUpBtn.className = 'scribe-library-hicon scribe-library-colup';
  colUpBtn.innerHTML = slotIcon('back22');
  colUpBtn.title = 'Up one folder';
  colUpBtn.setAttribute('aria-label', 'Up one folder');
  colUpBtn.hidden = true;
  colUpBtn.addEventListener('click', () => {
    if (storageOpen) closeStorage();
    else openDir(currentDir.includes('/') ? currentDir.slice(0, currentDir.lastIndexOf('/')) : '');
  });
  const colGlyph = document.createElement('span');
  colGlyph.className = 'scribe-library-colglyph';
  colGlyph.innerHTML = opts.glyph;
  const colName = document.createElement('span');
  colName.className = 'scribe-library-colname';
  const colSearchBtn = document.createElement('button');
  colSearchBtn.className = 'scribe-library-hicon scribe-library-colsearch-btn';
  colSearchBtn.setAttribute('aria-expanded', 'false');
  colSearchBtn.innerHTML = slotIcon('search22');
  colSearchBtn.title = 'Search or filter by name';
  colSearchBtn.setAttribute('aria-label', 'Search or filter by name');
  const colMoreBtn = document.createElement('button');
  colMoreBtn.className = 'scribe-library-hicon scribe-library-colmore';
  colMoreBtn.innerHTML = slotIcon('more22');
  colMoreBtn.title = 'Folder actions';
  colMoreBtn.setAttribute('aria-label', 'Folder actions');
  colMoreBtn.setAttribute('aria-haspopup', 'menu');
  const colViewBtn = document.createElement('button');
  colViewBtn.className = 'scribe-library-hbtn scribe-library-colview icon-only';
  colViewBtn.innerHTML = `<span class="scribe-library-colview-glyph">${VIEW_LIST_SVG}</span>${CHEVRON_SVG}`;
  colViewBtn.title = 'View';
  colViewBtn.setAttribute('aria-label', 'View');
  colViewBtn.setAttribute('aria-haspopup', 'menu');
  colViewBtn.hidden = true;
  colTitle.append(colUpBtn, colGlyph, colName);
  colBar.append(colSearchBtn, colMoreBtn);
  const colSash = document.createElement('div');
  colSash.className = 'scribe-library-colsash';
  colSash.hidden = true;
  colSash.setAttribute('role', 'separator');
  colSash.setAttribute('aria-orientation', 'vertical');
  colSash.setAttribute('aria-label', 'Resize the folder column');
  colSash.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = columnShown();
    const chosenW = columnW;
    let closing = false;
    colSash.classList.add('drag');
    viewer.pdfViewerElem.classList.add('scribe-group-drag');
    viewer._beginSidebarResize();
    const onMove = (/** @type {PointerEvent} */ ev) => {
      const want = Math.round(startW + ev.clientX - startX);
      // Without a toolbar there is no toggle to reopen a thrown-closed column.
      const close = !!colToggle && want < COLUMN_MIN_W - 60;
      const width = Math.max(COLUMN_MIN_W, Math.min(columnMax(), want));
      if (width === columnW && close === closing) return;
      closing = close;
      columnW = width;
      surface.classList.toggle('closing', closing);
      layoutColumn();
    };
    const onUp = () => {
      colSash.classList.remove('drag');
      surface.classList.remove('closing');
      viewer.pdfViewerElem.classList.remove('scribe-group-drag');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      viewer._endSidebarResize();
      if (closing) {
        columnW = chosenW;
        columnOpen = false;
        applyForm();
        return;
      }
      saveColumnW();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  colSash.addEventListener('dblclick', () => {
    columnW = COLUMN_DEFAULT_W;
    saveColumnW();
    layoutColumn();
  });
  surface.insertBefore(colHead, subBar);
  surface.insertBefore(filterLine, subBar);
  surface.appendChild(colSash);

  /** @type {?HTMLSpanElement} */
  let colToggle = null;
  if (viewer.toolbarElem && isLibrary) {
    colToggle = makeIconButton('Hide the folder', barIcon('folder'));
    colToggle.classList.add('scribe-library-col-toggle');
    colToggle.style.display = 'none';
    colToggle.addEventListener('click', () => {
      if (!visible) {
        columnOpen = true;
        activate();
        return;
      }
      columnOpen = !columnOpen;
      applyForm();
    });
    viewer.toolbarElemStart.insertBefore(colToggle, barTitle ? barTitle.nextSibling : viewer.toolbarElemStart.firstChild);
  }
  const syncColumnToggle = () => {
    if (!colToggle) return;
    colToggle.style.display = columnReady() ? '' : 'none';
    const shown = visible && form === 'column' && columnOpen;
    colToggle.classList.toggle('active', shown);
    colToggle.dataset.tip = shown ? 'Hide the folder' : 'Show the folder';
    colToggle.ariaLabel = colToggle.dataset.tip;
  };
  const syncColumnHead = () => {
    if (colHead.hidden) return;
    const barWasHidden = colBar.hidden;
    colGlyph.hidden = storageOpen;
    colBar.hidden = storageOpen;
    if (storageOpen && colSearchOpen) closeColSearch({ focus: false });
    if (storageOpen) {
      colName.textContent = 'Library storage';
      colName.title = '';
      colUpBtn.hidden = false;
      colUpBtn.title = `Back to ${store?.root.name ?? opts.name}`;
    } else {
      const leaf = currentDir ? (currentDir.split('/').pop() || currentDir) : (store?.root.name ?? opts.name);
      colName.textContent = leaf;
      colName.title = currentDir ? `${store?.root.name ?? opts.name}/${currentDir}` : leaf;
      colUpBtn.hidden = !currentDir;
      colUpBtn.title = 'Up one folder';
      // The bar could not be measured while it was hidden.
      if (barWasHidden) fitColBar();
    }
    colUpBtn.setAttribute('aria-label', colUpBtn.title);
  };
  /** Which controls are currently folded into the More menu. */
  const folded = {
    view: false, sort: false, new: false, refresh: false,
  };
  const fitColBar = () => {
    if (colHead.hidden || colBar.hidden || viewSeg.parentElement !== colBar) return;
    // Unhidden before need() sums visible child widths.
    colMoreBtn.hidden = false;
    viewSeg.hidden = false;
    colViewBtn.hidden = true;
    sortBtn.classList.remove('icon-only');
    newBtn.classList.remove('icon-only');
    sortWrap.hidden = false;
    newWrap.hidden = readOnly;
    refreshBtn.hidden = readOnly;
    folded.view = false;
    folded.sort = false;
    folded.new = false;
    folded.refresh = false;
    const need = () => {
      let w = 12 - 4;
      for (const el of colBar.children) {
        // The search field floats over the bar and takes no room in it.
        if (/** @type {HTMLElement} */ (el).hidden || el === searchField) continue;
        w += el.getBoundingClientRect().width + 4;
      }
      return w;
    };
    const steps = [
      () => { refreshBtn.hidden = true; folded.refresh = !readOnly; },
      () => newBtn.classList.add('icon-only'),
      () => sortBtn.classList.add('icon-only'),
      () => { viewSeg.hidden = true; colViewBtn.hidden = false; },
      () => { newWrap.hidden = true; folded.new = !readOnly; },
      () => { sortWrap.hidden = true; folded.sort = true; },
      () => { colViewBtn.hidden = true; folded.view = true; },
    ];
    for (const step of steps) {
      if (need() <= colBar.clientWidth) break;
      step();
    }
    colMoreBtn.hidden = !(folderActions.length || folded.view || folded.sort || folded.new);
  };
  let colSearchOpen = false;
  /** Fit the placeholder to the field's inner width. */
  const syncFieldSize = () => {
    const style = getComputedStyle(searchField);
    let width;
    if (searchField.parentElement === colBar) {
      if (!colSearchOpen) return;
      // .searching transitions to width: calc(100% - 16px) and padding: 0 8px, so searchField reaches its open size only after the animation.
      width = colBar.clientWidth - 16 - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) - 16;
    } else {
      if (searchField.getAnimations().length) return;
      width = searchField.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    }
    searchInput.placeholder = width < 250 ? 'Search' : 'Search or filter by name';
  };
  const fieldObserver = new ResizeObserver(syncFieldSize);
  fieldObserver.observe(searchField);
  /** Title the clear button "Close" while the open column field has no text, and "Clear" otherwise. */
  const syncClearTitle = () => {
    const title = colSearchOpen && !searchInput.value ? 'Close' : 'Clear';
    clearBtn.title = title;
    clearBtn.setAttribute('aria-label', title);
  };
  /**
   * Show or hide the column's search field in its bar.
   * @param {boolean} open
   * @param {{still?: boolean}} [options] - `still` makes the change without its motion.
   */
  const setColSearch = (open, { still = false } = {}) => {
    colSearchOpen = open;
    syncFieldSize();
    if (still) {
      colBar.classList.add('still');
      requestAnimationFrame(() => { requestAnimationFrame(() => colBar.classList.remove('still')); });
    }
    colBar.classList.toggle('searching', open);
    colSearchBtn.setAttribute('aria-expanded', String(open));
    colSearchBtn.tabIndex = open ? -1 : 0;
    syncClearTitle();
    fitColBar();
  };
  const openColSearch = ({ focus = true, still = false } = {}) => {
    if (storageOpen) closeStorage();
    for (const dropdown of [moreDropdown, sortDropdown, viewDropdown, newDropdown, filterDropdown]) dropdown.close();
    if (!colSearchOpen) setColSearch(true, { still });
    if (!focus) return;
    searchInput.focus({ preventScroll: true });
    searchInput.select();
  };
  /**
   * Close the column's search field and end its search.
   * @param {{focus?: boolean}} [options] - `focus` returns focus to the magnifier button.
   */
  const closeColSearch = ({ focus = true } = {}) => {
    if (!colSearchOpen) return;
    setColSearch(false);
    clearSearch();
    if (focus) colSearchBtn.focus({ preventScroll: true });
  };
  colSearchBtn.addEventListener('click', () => openColSearch());
  // The finder bar's handler for presses on the field is inert in the column, where its measurements are cleared.
  searchField.addEventListener('pointerdown', (e) => {
    if (!colSearchOpen || e.button !== 0 || e.target === searchInput || clearBtn.contains(/** @type {Node} */ (e.target))) return;
    e.preventDefault();
    searchInput.focus({ preventScroll: true });
  });
  const positionSurface = () => {
    const column = visible && form === 'column';
    surface.style.top = `${column ? (viewer._phoneUi ? 0 : viewer.toolbarHeight) : viewer._topBarsHeight()}px`;
    surface.style.bottom = `${viewer._bottomBarsHeight()}px`;
    surface.style.width = column ? `${columnShown()}px` : '';
    surface.style.right = column ? 'auto' : '';
    if (visible && !colHead.hidden) fitColBar();
    if (visible) {
      fitSubBar();
      fitFilterReach();
    }
  };
  const resizeObserver = new ResizeObserver(positionSurface);
  resizeObserver.observe(viewer.pdfViewerElem);
  const layoutColumn = () => {
    positionSurface();
    viewer._relayout();
  };

  /**
   * Put the showing surface in the form the window calls for.
   * @param {{render?: boolean}} [options] - `render` rebuilds the body when the form changed.
   */
  const applyForm = ({ render: doRender = true } = {}) => {
    if (!visible) return;
    if (isLibrary && viewer._tabs.length > 0 && !columnReady()) {
      columnHidByPhone = !!viewer._phoneUi;
      deactivate();
      return;
    }
    const next = columnReady() ? 'column' : 'full';
    const nextHead = next === 'full' && barControls && !viewer._phoneUi ? 'bar' : 'col';
    const changed = next !== form || nextHead !== controlsIn;
    const wasShown = surface.style.display !== 'none';
    if (changed) {
      form = next;
      controlsIn = nextHead;
      if (controlsIn === 'col') {
        finderBar?.reset();
        searchField.hidden = false;
        colBar.appendChild(searchField);
        for (const el of readOnly ? [viewSeg, colViewBtn, sortWrap, filterBtn] : [viewSeg, colViewBtn, sortWrap, newWrap, refreshBtn, filterBtn]) colBar.insertBefore(el, colSearchBtn);
        setColSearch(!!searchInput.value, { still: true });
      } else {
        setColSearch(false, { still: true });
        const ctl = /** @type {HTMLElement} */ (barControls);
        ctl.insertBefore(searchField, ctl.firstChild);
        filterWrap.appendChild(filterBtn);
        for (const el of readOnly ? [filterWrap, viewSeg, sortWrap] : [filterWrap, viewSeg, sortWrap, newSep, newWrap, refreshBtn]) ctl.insertBefore(el, moreWrap);
        for (const el of [viewSeg, sortWrap, newWrap, refreshBtn]) el.hidden = false;
        colViewBtn.hidden = true;
        sortBtn.classList.remove('icon-only');
        newBtn.classList.remove('icon-only');
      }
      syncViewUI();
      lastRenderKey = '';
    }
    colSash.hidden = form !== 'column';
    surface.classList.toggle('column', form === 'column');
    if (controlsIn === 'bar') swapBarIn();
    else swapBarOut();
    if (form === 'full') {
      if (viewer._rightGroup && !viewer._groupTabs(1).length) viewer._closeGroup();
      viewer._setActiveGroup(0);
      viewer._searchBar?.closeSearch();
      surface.style.display = 'flex';
    } else {
      surface.style.display = columnOpen ? 'flex' : 'none';
    }
    const endsStorage = form === 'column' && !columnOpen && storageOpen;
    if (endsStorage) storageOpen = false;
    syncHeadForStore();
    syncColumnHead();
    syncColumnToggle();
    positionSurface();
    viewer._syncFrontSurface();
    viewer._relayout();
    if ((changed || endsStorage) && doRender && store && manifest) render({ revealSelection: changed });
    // A list built while the surface was hidden had no width to fit, so it is fitted before the surface's first paint.
    else if (!wasShown && surface.style.display !== 'none') listColsRefit?.();
    // A tab switch changes the document in front, which the Details section describes when nothing is selected.
    detailsSection.sync();
  };

  /**
   * Put the surface on screen, in the form the window calls for.
   * @param {{render?: boolean}} [options] - `render` rebuilds the body afterwards.
   */
  const activate = ({ render: doRender = true } = {}) => {
    for (const inst of viewer._libraryInstances) {
      if (inst !== api && inst.visible()) inst.hide();
    }
    visible = true;
    columnHidByPhone = false;
    viewer._returnSurface = api;
    if (homeTab) {
      viewer._tabStrip?.setPinnedActive(true);
      homeTab.classList.add('active');
    }
    applyForm({ render: false });
    if (visible && doRender) render({ revealSelection: true });
  };

  /** Take the surface off screen, giving a document the front. */
  const deactivate = () => {
    visible = false;
    storageOpen = false;
    closeCardMenu();
    swapBarOut();
    viewer._searchBar?.rehome();
    if (homeTab) {
      viewer._tabStrip?.setPinnedActive(false);
      homeTab.classList.remove('active');
    }
    surface.style.display = 'none';
    surface.classList.remove('column');
    syncColumnToggle();
    viewer._syncFrontSurface();
    viewer._relayout();
  };
  /** @type {LibraryInstance} */
  const api = /** @type {LibraryInstance} */ ({});

  /** Show the active header controls only while a store is open. */
  const syncHeadForStore = () => {
    if (barSwapped && barTitle && barControls) {
      barTitle.style.display = store ? '' : 'none';
      barControls.style.display = store ? '' : 'none';
    }
    colHead.hidden = controlsIn !== 'col' || !store;
  };
  /** Toolbar elements hidden while the document library's full-window controls occupy the toolbar. */
  const mainBarParts = () => {
    /** @type {HTMLElement[]} */
    const parts = [];
    for (const el of [...viewer.toolbarElemStart.children]) {
      if (el !== viewer._appMenu?.menuWrap && el !== barTitle) parts.push(/** @type {HTMLElement} */(el));
    }
    if (viewer._toolbarButtonsElem) parts.push(viewer._toolbarButtonsElem);
    for (const el of [...viewer.toolbarElemEnd.children]) {
      if (el !== barControls && !el.classList.contains('scribe-shell-corner')) parts.push(/** @type {HTMLElement} */(el));
    }
    return parts;
  };
  /** Replace the toolbar's document controls with the document library's controls. */
  const swapBarIn = () => {
    if (!barTitle || !barControls || barSwapped) return;
    barSwapped = true;
    for (const el of mainBarParts()) {
      hiddenBarElems.push({ el, display: el.style.display });
      el.style.display = 'none';
    }
    syncHeadForStore();
    // The stock end zone takes half the bar and never shrinks below its content, so a tight bar pushes the document library's controls off the edge.
    priorEndZoneFlex = viewer.toolbarElemEnd.style.flex;
    viewer.toolbarElemEnd.style.flex = '0 1 auto';
    viewer.toolbarElemEnd.style.minWidth = '0';
    viewer.toolbarElem?.classList.add('scribe-library-bar');
    syncBar();
  };
  const swapBarOut = () => {
    if (!barSwapped) return;
    barSwapped = false;
    finderBar?.reset();
    titleDropdown.close();
    /** @type {HTMLElement} */ (barTitle).style.display = 'none';
    /** @type {HTMLElement} */ (barControls).style.display = 'none';
    for (const { el, display } of hiddenBarElems) el.style.display = display;
    hiddenBarElems = [];
    viewer.toolbarElemEnd.style.flex = priorEndZoneFlex;
    viewer.toolbarElemEnd.style.minWidth = '';
    viewer.toolbarElem?.classList.remove('scribe-library-bar');
    // A resize while the bar was swapped measured hidden controls, so re-shed against the restored bar.
    viewer._syncModeOverflow?.();
  };
  // --- Persistence helpers ------------------------------------------------

  const saveManifestSoon = () => {
    if (manifestTimer !== null) return;
    manifestTimer = window.setTimeout(() => {
      manifestTimer = null;
      if (store && manifest) store.writeManifest(manifest).catch(() => { });
    }, 1000);
  };

  const buildResumeRecord = () => {
    const activeT = viewer._tabs[viewer._activeTab];
    const libTabs = viewer._tabs.filter((t) => ownsTab(t) && (t.libraryHash || t.libraryRelPath));
    if (!libTabs.length) return null;
    return {
      v: 2,
      folder: store?.id ?? '',
      tabs: libTabs.map((t) => {
        const shown = t.view ? null : viewer._viewerShowing(t.doc);
        if (shown) viewer._recordTabView(t, shown);
        const left = t.lastView && t.lastView.n === (t.lastPage ?? 0) && t.lastView.pageY != null ? t.lastView : null;
        return {
          hash: t.libraryHash || '',
          relPath: t.libraryRelPath || '',
          page: t.lastPage ?? 0,
          ...(t.preview ? { preview: true } : {}),
          ...(left ? {
            view: {
              y: Math.round(left.pageY),
              ...(left.zoom ? { zoom: left.zoom, x: Math.round(left.cx) } : {}),
              ...(left.fit ? { fit: left.fit } : {}),
            },
          } : {}),
        };
      }),
      active: activeT ? libTabs.indexOf(activeT) : -1,
      view: null,
      lib: visible && form === 'full' ? 1 : 0,
    };
  };
  /**
   * Write the record a reload or relaunch restores from.
   * The `pagehide` call is the authoritative one, since web storage is synchronous and so completes as the page unloads.
   */
  const writeResumeRecord = () => {
    // Only the document library's tabs come back after a reload, because a portfolio's members are gone with it.
    if (!isLibrary || restoringTabs || !viewer._resumeOwner) return;
    try {
      const record = buildResumeRecord();
      if (!record) {
        resumeStorage.removeItem(RESUME_STORAGE_KEY);
        return;
      }
      resumeStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(record));
    } catch { /* Storage unavailable. */ }
  };

  /**
   * The recognition run under way and the fill animation that follows its progress, or null between runs.
   * `total` starts as an estimate from the entry until the run reports the actual page count.
   * `finishing` is true once an Accurate run has finished its pages and is in the passes after them, which Cancel cannot interrupt.
   * @type {?{path: string, mode: 'speed'|'quality', total: number, done: number, finishing: boolean, slots: Array<{start: number, pace: number, first: boolean}>,
   *   tailStart: ?number, shown: number, velocity: number, frameAt: number}}
   */
  let activeRun = null;
  /** Last-frame fill velocity in dash units per ms handed off to the ring closing animation. */
  let fillHandoff = 0;
  /**
   * Estimated milliseconds per page by recognition mode, updated from completed runs.
   * `first` covers a run's initial wave, including document open and engine warm-up.
   * `steady` covers the remaining pages.
   * @type {Record<'speed'|'quality', {first: number, steady: number}>}
   */
  const fillPace = { speed: { first: 3500, steady: 2000 }, quality: { first: 7000, steady: 5000 } };
  /**
   * Relative paths of documents whose recognition finished while their location was on screen.
   * Each keeps its check mark until the view switches to another location in the document library.
   * @type {Set<string>}
   */
  const doneHere = new Set();
  /** Relative paths whose recognition was aborted by a revert. @type {Set<string>} */
  const silentStops = new Set();
  /**
   * Create the tracking state for a recognition batch since the queue last drained.
   * Progress fractions are stored here so they survive list remounts.
   * @returns {{done: number, failed: string[], donePages: Map<string, number>, folders: Map<string, {shown: number, queued: number, frameAt: number}>, jobShown: number, jobAt: number,
   *   lastDone: ?string}}
   */
  const newQueueRun = () => ({
    done: 0, failed: [], donePages: new Map(), folders: new Map(), jobShown: 0, jobAt: 0, lastDone: null,
  });
  let queueRun = newQueueRun();
  /** Last failure banner shown by this instance. @type {?{run: {done: number, failed: string[]}, final: boolean, text: string}} */
  let failureNotice = null;
  /** Frame request for the post-recognition list rebuild, which waits for a ring to finish closing after the queue drains. */
  let drainRebuildRaf = 0;
  /** @type {?{relPath: string, phase: 'reverted'|'restored'}} The card's transient post-revert line. */
  let revertFeedback = null;
  /** @type {?number} */
  let revertFeedbackTimer = null;
  /** @type {?{relPath: string, hash: string, editedAt?: number, recognizedAt?: number, phase: 'reverting'|'reverted'|'restoring'}} */
  let revertUndo = null;

  /**
   * Bring the manifest entry up to date after a sidecar checkpoint.
   * @param {string} hash
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {boolean} recognized - Whether a recognition run completed since the previous checkpoint.
   */
  const afterSidecarSaved = async (hash, doc, recognized) => {
    if (!store || !manifest) return;
    const entry = Object.values(manifest.docs).find((e) => e.hash === hash);
    if (!entry) return;
    entry.editedAt = doc.sessionMarks.editedAt ?? Date.now();
    if (recognized) {
      // Recorded whether or not any page's recognition was kept, so the document is not offered again.
      entry.recognizedAt = doc.sessionMarks.recognizedAt ?? Date.now();
      entry.pagesToRecognize = 0;
      entry.layerTrusted = true;
      delete entry.ocrError;
    }
    // A save can delete, insert or rotate pages, and a provisional document lays its pages out from these.
    const pagesBefore = entry.pageCount;
    entry.pageCount = doc.pageMetrics.length;
    entry.pageDims = doc.pageMetrics.map((pm) => [
      Math.round(pm.dims.width * 100) / 100, Math.round(pm.dims.height * 100) / 100, pm.rotation || 0,
    ]);
    const keys = await previewKeysOf(doc);
    const before = JSON.stringify([pagesBefore, entry.pageSources ?? null, entry.pageEdits ?? null]);
    const live = new Set(Object.entries(keys.pageEdits ?? {}).map(([n, key]) => previewId(keys.pageSources?.[Number(n)] ?? Number(n), key)));
    /** @type {Array<[number, string]>} The edit previews this save retired. */
    const retired = [];
    for (const [n, key] of Object.entries(entry.pageEdits ?? {})) {
      const sourcePageN = entry.pageSources?.[Number(n)] ?? Number(n);
      if (!live.has(previewId(sourcePageN, key))) retired.push([sourcePageN, key]);
    }
    if (keys.pageSources) entry.pageSources = keys.pageSources;
    else delete entry.pageSources;
    if (keys.pageEdits) entry.pageEdits = keys.pageEdits;
    else delete entry.pageEdits;
    // previewKeysOf records pages from other files only as -1 in pageSources, so changes to them can leave before unchanged.
    if (JSON.stringify([entry.pageCount, entry.pageSources ?? null, entry.pageEdits ?? null]) !== before || keys.pageSources?.includes(-1)) sessions.resetPages(hash, retired);
    saveManifestSoon();
  };

  /**
   * Store a new cover for a document whose first page no longer matches the stored one.
   * Updates the manifest entry in memory without saving, so the caller must persist the manifest when this resolves to true.
   * @param {string} hash
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @returns {Promise<boolean>} Whether a new cover was stored.
   */
  const updateCover = async (hash, doc) => {
    if (!store || !manifest) return false;
    const entry = Object.values(manifest.docs).find((e) => e.hash === hash);
    if (!entry) return false;
    try {
      const pictured = await coverOf(doc);
      if (pictured === (entry.coverOf ?? PRISTINE_COVER)) return false;
      const cover = await renderCover(doc);
      if (!cover) return false;
      await store.writeThumb(hash, cover);
      sessions.setCover(hash, cover);
      entry.coverOf = pictured;
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Checkpoint-save one document library tab's sidecar when it has unsaved edits.
   * Resolves once no save of the tab is under way, so a caller that closes the document next never closes it under a save.
   * @param {?{doc: Object, name?: string, libraryHash?: string, libraryDirty?: boolean, librarySaving?: ?Promise<void>, libraryRecognized?: boolean,
   *   librarySaveFailed?: string}} tab - `librarySaveFailed` holds the report of a failed save until a save goes through.
   * @param {{lift?: boolean, deferCover?: boolean}} [options] - `lift` writes a session's unsaved edits, which a checkpoint otherwise leaves in memory until the session's Save.
   *   `deferCover` skips updating the cover so the caller can update it later.
   */
  const saveTabIfDirty = async (tab, { lift = false, deferCover = false } = {}) => {
    if (tab && tab.draftOwner === instanceId) {
      const draftDoc = tab.doc;
      if (!lift || !store || !ingest || !manifest || draftDoc.pageMetrics.length === 0) return;
      if (!(await store.ensureWritable())) {
        viewer._showToast(`Couldn't save “${tab.name}” — editing ${store.root.name} wasn't allowed.`);
        return;
      }
      let relPath;
      try {
        const data = await draftDoc.exportData('pdf', { displayMode: 'invis', addOverlay: true });
        relPath = await store.importSourceFile(tab.name, new Blob([data], { type: 'application/pdf' }), tab.draftDir ?? '');
      } catch (err) {
        viewer._showToast(`Couldn't save “${tab.name}” — ${err instanceof Error ? err.message : 'the file could not be written'}.`);
        return;
      }
      const written = await store.readFile(relPath);
      await ingest.enqueue(relPath, { size: written.size, mtime: written.lastModified });
      selectedPaths.clear();
      selectedPaths.add(relPath);
      selAnchor = relPath;
      render({ revealSelection: true });
      ingest.start();
      // Clear draft status before reopening so a failed openLibraryDoc cannot make a later Save import a duplicate file.
      delete tab.draftOwner;
      delete tab.draftDir;
      const hash = await hashBytes(await written.arrayBuffer());
      const entry = manifest.docs[relPath];
      if (!entry.hash) entry.hash = hash;
      // Reopen the tab from the written file so later sidecar saves reference page numbers in the saved PDF.
      /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
      let doc;
      try {
        doc = await openLibraryDoc(store, relPath, { ...entry, hash }, { deferText: true, sessions });
      } catch (err) {
        viewer._showToast(`Saved “${titleOf(relPath)}”, but it could not be opened in place of the new PDF — ${failureCause(err)}.`);
        return;
      }
      tab.name = titleOf(relPath);
      tab.libraryOwner = instanceId;
      tab.libraryRelPath = relPath;
      tab.libraryHash = hash;
      entry.lastOpened = Date.now();
      saveManifestSoon();
      await viewer._replaceTabDoc(tab, { doc, initialPage: viewer.doc === draftDoc ? viewer.scribe.state.cp.n : undefined, name: tab.name });
      wrapMutators(doc, tab);
      /** @type {{findMatches?: ?ReturnType<typeof loads.findThroughIndex>}} */ (/** @type {unknown} */ (doc)).findMatches = loads.findThroughIndex(hash, doc);
      return;
    }
    // A tab another instance opened (the document library's, or another portfolio's) checkpoints through that instance.
    if (!ownsTab(tab)) return;
    if (!tab || !tab.libraryHash || !store) return;
    const hash = tab.libraryHash;
    // This checkpoint is the only per-tab exit hook, so a tab's visited pages are persisted here too.
    // Dirty tabs wait until after writing the sidecar because `persistRasterWindow` renders from saved files on disk.
    const persistVisited = () => {
      const entry = manifest ? Object.values(manifest.docs).find((e) => e.hash === hash) : null;
      if (entry && tab.libraryRelPath) loads.persistRasterWindow(tab.libraryRelPath, entry, tab.lastPage ?? 0);
    };
    // A line edit still committing lands first, so the hold below sees it and a lifted save carries it.
    const landing = viewer._modes?.commitInFlight(tab);
    if (landing) await landing;
    if (!lift && viewer._modes?.dirty(tab)) {
      persistVisited();
      return;
    }
    // What is edited during a save is still unsaved after it, and is saved here.
    while (tab.librarySaving) await tab.librarySaving;
    if (!tab.libraryDirty) {
      persistVisited();
      return;
    }
    tab.libraryDirty = false;
    tab.librarySaving = (async () => {
      const importing = ingest;
      importing?.savesInFlight.add(tab.libraryHash);
      try {
        // The marks travel in the sidecar's session block, so a later ingest reads them back from the file.
        const recognized = !!tab.libraryRecognized;
        const now = Date.now();
        const doc = /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */ (tab.doc);
        await doc.textReady;
        if (doc._textMissing) {
          tab.libraryDirty = true;
          return;
        }
        doc.sessionMarks.editedAt = now;
        if (recognized) doc.sessionMarks.recognizedAt = now;
        const entriesOf = () => (manifest ? Object.values(manifest.docs).filter((e) => e.hash === hash) : []);
        const records = await store.recordsBlob(hash);
        // writeSavedDoc updates doc._saved before the sidecar is written to disk.
        // Restoring it on write failure keeps a later retry from seeing saved.textChanged as false and skipping the search index update.
        const savedBefore = doc._saved;
        const saved = await writeSavedDoc(doc);
        const sidecar = new Blob(saved.parts);
        try {
          await store.writeSidecar(hash, sidecar, saved.origins);
        } catch (err) {
          doc._saved = savedBefore;
          throw err;
        }
        // Post the index update only after writeSidecar succeeds so a failed write does not index text that never reached disk.
        // LibraryIngest._refresh skips a stale document while its save is in flight, so re-index when indexStale is set even if no text changed.
        if (records && (saved.textChanged || entriesOf().some((e) => e.indexStale))) {
          engine.addDoc(hash, records, sidecar).then(() => {
            if (tearingDown || destroyed) return;
            // Only clear indexStale if no newer save has updated editedAt while this detached addDoc was in flight.
            const entries = entriesOf();
            if (entries.some((e) => e.indexStale) && entries[0].editedAt === now) {
              for (const e of entries) delete e.indexStale;
              saveManifestSoon();
            }
          }, () => {
            if (tearingDown || destroyed) return;
            const entries = entriesOf();
            if (!entries.length) return;
            for (const e of entries) e.indexStale = true;
            saveManifestSoon();
          });
        }
        sessions.dropPixels(hash);
        tab.libraryRecognized = false;
        if (tab.librarySaveFailed && viewer._banner?.querySelector('.scribe-banner-text')?.textContent === tab.librarySaveFailed) viewer._hideBanner();
        tab.librarySaveFailed = undefined;
        await afterSidecarSaved(hash, tab.doc, recognized);
        if (!deferCover && await updateCover(hash, tab.doc)) saveManifestSoon();
        persistVisited();
      } catch (err) {
        tab.libraryDirty = true;
        // Unsaved edits live only in the open tab, so keep a banner visible instead of a transient toast.
        if (!tab.librarySaveFailed) {
          const reason = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '').replace(/\.$/, '') : 'the file could not be written';
          tab.librarySaveFailed = `Changes to “${tab.name || 'this document'}” were not saved: ${reason}. They are kept while the document stays open.`;
          viewer._showBanner(tab.librarySaveFailed);
        }
      } finally {
        importing?.savesInFlight.delete(tab.libraryHash);
      }
    })();
    try {
      await tab.librarySaving;
    } finally {
      tab.librarySaving = null;
    }
  };

  // --- Rendering ----------------------------------------------------------

  /**
   * Navigate the browse view to a directory ('' for the root).
   * Navigating exits any active search.
   * @param {string} dirPath
   * @param {{push?: boolean}} [how] - `push: false` revisits a folder from the history, as Back and Forward do.
   */
  const openDir = (dirPath, { push = true } = {}) => {
    if (push) {
      dirHistory.length = dirHistAt + 1;
      dirHistory.push(dirPath);
      dirHistAt = dirHistory.length - 1;
    }
    const from = currentDir;
    const up = from !== '' && (dirPath === '' || from.startsWith(`${dirPath}/`));
    const came = up ? `${dirPath ? `${dirPath}/` : ''}${from.slice(dirPath ? dirPath.length + 1 : 0).split('/')[0]}/` : '';
    currentDir = dirPath;
    if (dirPath !== from) doneHere.clear();
    filterAllFolders = false;
    selectedPaths.clear();
    selAnchor = came || null;
    if (came) selectedPaths.add(came);
    clearSearch({ render: false });
    render();
    body.scrollTop = 0;
    const cameElem = came ? /** @type {?HTMLElement} */ (body.querySelector(`[data-rel-path="${CSS.escape(came)}"]`)) : null;
    if (cameElem) {
      cameElem.focus({ preventScroll: true });
      cameElem.scrollIntoView({ block: 'nearest' });
    }
  };

  /**
   * Build the empty-state note for a list with nothing to show, or the note for a subfolder the last walk could not list.
   * @param {'filter' | 'dir' | 'unread'} note
   * @returns {HTMLDivElement}
   */
  const buildEmptyNote = (note) => {
    const empty = document.createElement('div');
    empty.className = 'scribe-library-empty';
    if (note === 'unread') {
      const err = ingest?.unreadable.get(currentDir);
      const refused = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      empty.textContent = refused ? "Couldn't read this folder — access to it was refused." : "Couldn't read this folder.";
      if (!refused && err instanceof Error) empty.title = err.message;
      return empty;
    }
    if (note !== 'filter') {
      empty.textContent = 'This folder is empty.';
      return empty;
    }
    empty.classList.add('miss');
    const line = document.createElement('div');
    line.className = 't';
    empty.appendChild(line);
    const elsewhere = currentDir && !filterAllFolders ? Object.keys(manifest?.docs ?? {}).filter((p) => !inReach(p) && passesFilters(p)).length : 0;
    line.textContent = elsewhere ? `No documents in ${currentDir.split('/').pop()} match.` : 'No documents match.';
    if (elsewhere) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = `${elsewhere} in other folders ${elsewhere === 1 ? 'does' : 'do'}.`;
      empty.appendChild(hint);
    }
    return empty;
  };
  let pathBarRoot = '';
  let pathBarDir = '';
  /** Sync the toolbar title, history buttons, and path bar to the current location. */
  const syncBar = () => {
    const segs = currentDir ? currentDir.split('/') : [];
    const rootLabel = isLibrary && store ? store.root.name : opts.name;
    const leaf = segs.length ? segs[segs.length - 1] : rootLabel;
    if (finderBar) {
      titleName.setAttribute('aria-label', leaf);
      const parent = isLibrary && store ? folderDirs.get(store.id) : undefined;
      const separator = shell?.platform === 'win32' ? '\\' : '/';
      titleName.dataset.tip = parent ? [parent.replace(/[/\\]$/, ''), rootLabel, ...segs].join(separator) : [rootLabel, ...segs].join(' › ');
      if (barSwapped && store) finderBar.fit(leaf);
      else finderBar.reset();
      backBtn.disabled = !(searching() || dirHistAt > 0);
      fwdBtn.disabled = searching() || dirHistAt >= dirHistory.length - 1;
    }
    if (pathBarRoot === rootLabel && pathBarDir === currentDir && pathBar.hidden === !store) return;
    pathBarRoot = rootLabel;
    pathBarDir = currentDir;
    pathBar.replaceChildren();
    pathBar.hidden = !store;
    const parts = [{ label: rootLabel, path: '' }, ...segs.map((seg, i) => ({ label: seg, path: segs.slice(0, i + 1).join('/') }))];
    parts.forEach((part, i) => {
      if (i) {
        const sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = '›';
        pathBar.appendChild(sep);
      }
      const last = i === parts.length - 1;
      const item = document.createElement(last ? 'span' : 'button');
      item.className = last ? 'scribe-library-pathitem cur' : 'scribe-library-pathitem';
      item.textContent = part.label;
      item.dataset.full = part.label;
      if (!last) {
        item.dataset.dirTarget = part.path;
        item.addEventListener('click', () => openDir(part.path));
      }
      pathBar.appendChild(item);
    });
    if (pathBar.classList.contains('busy') || pathBar.classList.contains('held')) pathBar.append(jobElem, jobBtn, jobHair);
    fitPathBar();
  };

  /** Fit the path bar's contents to its width. */
  const fitPathBar = () => {
    if (!pathBar.clientWidth) return;
    const items = /** @type {HTMLElement[]} */ ([...pathBar.querySelectorAll('.scribe-library-pathitem')]);
    const sep = pathBar.querySelector('.sep');
    const sepW = sep ? sep.getBoundingClientRect().width : 0;
    let reserved = 0;
    if (jobElem.isConnected) {
      textMeasure.font = fontOf(jobCount);
      const ring = 14 + 6;
      // The button's negative right margin takes 5 px off its flow width.
      const buttonW = jobBtn.hidden ? 0 : jobBtn.getBoundingClientRect().width - 5;
      const room = pathBar.clientWidth - 20 - ring - buttonW - 10;
      const text = jobTexts.find((t) => textMeasure.measureText(t).width <= room) ?? jobTexts[jobTexts.length - 1];
      jobCount.textContent = text;
      if (!jobResting) {
        pathBar.classList.add('busy');
        pathBar.classList.remove('held');
        return;
      }
      reserved = ring + textMeasure.measureText(text).width + buttonW + 10;
      const beside = items.length > 0 && pathBar.clientWidth - 20 - reserved >= items.length * 40 + (items.length - 1) * sepW;
      pathBar.classList.toggle('held', beside);
      pathBar.classList.toggle('busy', !beside);
      if (!beside) return;
    }
    if (!items.length) return;
    for (const item of items) {
      item.textContent = item.dataset.full ?? '';
      item.removeAttribute('title');
    }
    const fonts = items.map(fontOf);
    const texts = items.map((item, i) => {
      textMeasure.font = fonts[i];
      return textMeasure.measureText(item.dataset.full ?? '').width;
    });
    const budget = pathBar.clientWidth - 20 - reserved - items.length * 10 - (items.length - 1) * sepW;
    if (texts.reduce((a, b) => a + b, 0) <= budget) return;
    let lo = 16;
    let hi = Math.max(...texts);
    for (let i = 0; i < 30; i++) {
      const cap = (lo + hi) / 2;
      if (texts.reduce((sum, t) => sum + Math.min(t, cap), 0) <= budget) lo = cap;
      else hi = cap;
    }
    items.forEach((item, i) => {
      if (texts[i] <= lo) return;
      item.textContent = midTrunc(item.dataset.full ?? '', lo, fonts[i]);
      item.title = item.dataset.full ?? '';
    });
  };
  const pathBarObserver = new ResizeObserver(() => fitPathBar());
  pathBarObserver.observe(pathBar);

  const buildMoreMenu = () => {
    moreMenu.replaceChildren();
    let sections = 0;
    /** @param {string} title */
    const section = (title) => {
      if (sections) {
        const sep = document.createElement('div');
        sep.className = 'scribe-library-menu-sep';
        moreMenu.appendChild(sep);
      }
      sections += 1;
      if (!title) return;
      const head = document.createElement('div');
      head.className = 'scribe-library-menu-head';
      head.textContent = title;
      moreMenu.appendChild(head);
    };
    /**
     * @param {string} label
     * @param {{on?: boolean, role?: string, icon?: string, disabled?: boolean, hint?: string, tip?: string, hover?: (on: boolean) => void}} how - `hint` says why a row is disabled.
     *   `tip` says what an enabled row does.
     * @param {() => void} act
     */
    const item = (label, how, act) => {
      const it = document.createElement('div');
      it.className = `scribe-library-menu-item${how.on ? ' on' : ''}${how.icon ? ' ic' : ''}`;
      it.setAttribute('role', how.role ?? 'menuitem');
      if (how.role === 'menuitemcheckbox' || how.role === 'menuitemradio') it.setAttribute('aria-checked', String(!!how.on));
      it.innerHTML = how.icon ?? MENU_CHECK_SVG;
      it.appendChild(document.createTextNode(label));
      if (how.disabled) {
        it.classList.add('disabled');
        it.setAttribute('aria-disabled', 'true');
        if (how.hint) it.title = how.hint;
      } else {
        if (how.tip) it.title = how.tip;
        it.addEventListener('click', () => {
          moreDropdown.close();
          act();
        });
      }
      if (how.hover) {
        it.addEventListener('mouseenter', () => how.hover?.(true));
        it.addEventListener('mouseleave', () => how.hover?.(false));
      }
      moreMenu.appendChild(it);
    };
    if (folded.view) {
      section('View');
      for (const [mode, label] of [['grid', 'Grid'], ['list', 'List'], ['compact', 'Compact']]) {
        item(label, { on: viewMode === mode, role: 'menuitemradio' }, () => setViewMode(/** @type {'grid' | 'list' | 'compact'} */(mode)));
      }
    }
    if (folded.sort) {
      section('Sort by');
      for (const sortItem of sortItems) {
        const mode = /** @type {keyof typeof SORT_LABELS} */ (sortItem.dataset.mode);
        item(SORT_LABELS[mode], { on: sortMode === mode, role: 'menuitemradio' }, () => sortItem.click());
      }
      const fields = filterFields();
      if (fields.length) {
        section('Group by');
        item('None', { on: !groupField, role: 'menuitemradio' }, () => setGroupField(null));
        for (const f of fields) item(f.label, { on: groupField === f.key, role: 'menuitemradio' }, () => setGroupField(f.key));
      }
      const sep = document.createElement('div');
      sep.className = 'scribe-library-menu-sep';
      moreMenu.appendChild(sep);
      item('Show other files', { on: showOthers, role: 'menuitemcheckbox' }, () => othersItem.click());
    }
    if (folded.new && !readOnly) {
      section('New');
      item('New folder', { icon: MENU_FOLDER_PLUS_SVG }, () => newFolderItem.click());
      if (!viewer._phoneUi) item('New PDF', { icon: MENU_PAGE_SVG }, () => newPdfItem.click());
      item('New PDF from files…', { icon: MENU_PAGES_SVG }, () => newPdfFromFilesItem.click());
      item('Add PDFs…', { icon: MENU_IMPORT_SVG }, () => addPdfsItem.click());
    }
    // folderActions already includes Refresh Folder, so skip the folded toolbar item to avoid a duplicate.
    if (folded.refresh && !readOnly && controlsIn === 'bar' && !folderActions.length) {
      section('');
      item('Refresh folder', { icon: MENU_REFRESH_SVG }, () => refreshBtn.click());
    }
    // Listed at every width, since on macOS the window has no app-menu button and this menu is the only one in it.
    if (folderActions.length) {
      section('');
      for (const row of folderActions) {
        if (row === 'sep') {
          const sep = document.createElement('div');
          sep.className = 'scribe-library-menu-sep';
          moreMenu.appendChild(sep);
          continue;
        }
        const hint = row.disabledHint?.() ?? null;
        item(row.label, {
          icon: row.svg || undefined, on: row.checked?.(), role: row.checked ? 'menuitemcheckbox' : undefined, disabled: !!hint, hint: hint ?? undefined, tip: row.tip, hover: row.hover,
        }, row.act);
      }
    }
  };
  /**
   * @param {HTMLElement} menu
   * @param {HTMLElement} anchor
   */
  const hostMenuUnder = (menu, anchor) => {
    const host = viewer.pdfViewerElem;
    if (menu.parentElement !== host) host.appendChild(menu);
    const hostRect = host.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    Object.assign(menu.style, { left: `${Math.max(4, anchorRect.left - hostRect.left)}px`, top: `${anchorRect.bottom - hostRect.top + 4}px`, right: 'auto' });
  };
  const moreDropdown = createDropdown({
    show: (anchor) => {
      buildMoreMenu();
      if (anchor === colMoreBtn) {
        hostMenuUnder(moreMenu, anchor);
      } else if (moreMenu.parentElement !== moreWrap) {
        moreWrap.appendChild(moreMenu);
        Object.assign(moreMenu.style, { left: '', top: '', right: '' });
      }
      moreMenu.style.display = '';
      return moreMenu;
    },
    hide: () => {
      moreMenu.style.display = 'none';
      previewClose(false);
    },
    rows: '.scribe-library-menu-item',
  });
  moreDropdown.attachTrigger(moreBtn);

  findBtn.addEventListener('click', () => {
    if (!finderBar || !barSwapped) return;
    if (finderBar.rowOpen() && document.activeElement === searchInput && !searchInput.value) findBtn.focus();
    else finderBar.focus();
  });
  if (finderBar) {
    findBtn.addEventListener('mousedown', (e) => { if (document.activeElement === searchInput) e.preventDefault(); });
    clearBtn.addEventListener('mousedown', (e) => { if (barSwapped) e.preventDefault(); });
  }
  const barObserver = new ResizeObserver(() => {
    if (barSwapped) syncBar();
  });
  if (viewer.toolbarElem) barObserver.observe(viewer.toolbarElem);

  // --- Field filters and groups --------------------------------------------

  /** Whether the open view can be narrowed by the documents' details. */
  const filterable = () => !!store?.details && !!manifest && !storageOpen;
  /** Clear selection and refresh the active view after a filter or scope change. */
  const afterFilterChange = () => {
    selectedPaths.clear();
    selAnchor = null;
    if (searching()) rerunContent();
    render();
  };
  /** Refresh the search or the document list after details change. */
  const detailsChanged = () => {
    if (!store || !manifest) return;
    const allowed = narrowedPaths();
    const kept = contentSearch.allowed;
    const same = allowed === null || kept === null ? allowed === kept : allowed.size === kept.size && [...allowed].every((p) => kept.has(p));
    if (searching()) {
      if (!same) rerunContent();
      render();
    } else if (fieldFiltersOn() || groupField) render();
  };
  /** @param {string} key @param {string} value */
  const toggleFilter = (key, value) => {
    const want = fieldFilters.get(key) ?? new Set();
    if (want.has(value)) want.delete(value);
    else want.add(value);
    if (want.size) fieldFilters.set(key, want);
    else fieldFilters.delete(key);
    afterFilterChange();
  };
  const clearFilters = () => {
    if (!fieldFilters.size) return;
    fieldFilters.clear();
    filterAllFolders = false;
    afterFilterChange();
  };
  /** @param {?string} key */
  const setGroupField = (key) => {
    if (key === groupField) return;
    groupField = key;
    foldedGroups.clear();
    selectedPaths.clear();
    selAnchor = null;
    render();
  };
  /** @type {?string} The field whose values the filter menu lists, or null while it lists the fields. */
  let filterMenuField = null;
  let filterMenuFind = '';
  /**
   * One row of the filter menu.
   * @param {HTMLElement} host
   * @param {string} label
   * @param {{role?: string, on?: boolean, count?: number, cls?: string, next?: boolean, back?: boolean, value?: string}} how
   * @param {() => void} act
   */
  const filterMenuRow = (host, label, how, act) => {
    const it = document.createElement('div');
    it.className = `scribe-library-menu-item${how.cls ? ` ${how.cls}` : ''}${how.on ? ' on' : ''}`;
    it.setAttribute('role', how.role ?? 'menuitem');
    it.tabIndex = -1;
    if (how.role === 'menuitemcheckbox') it.setAttribute('aria-checked', String(!!how.on));
    if (how.value !== undefined) it.dataset.value = how.value;
    if (how.back) it.innerHTML = slotIcon('chevron12');
    else if (how.cls !== 'plain') it.innerHTML = MENU_CHECK_SVG;
    const text = document.createElement('span');
    text.className = 'grow';
    text.textContent = label;
    it.appendChild(text);
    if (how.count !== undefined) {
      const n = document.createElement('span');
      n.className = 'count';
      n.textContent = String(how.count);
      it.appendChild(n);
    }
    if (how.next) it.insertAdjacentHTML('beforeend', slotIcon('chevron12', 'next'));
    it.addEventListener('click', act);
    host.appendChild(it);
    return it;
  };
  /** Fill the filter menu with the fields, or with the values of the field it is in. */
  const fillFilterMenu = () => {
    filterMenu.replaceChildren();
    const fields = filterFields();
    const field = fields.find((f) => f.key === filterMenuField);
    if (!field) {
      filterMenuField = null;
      const head = document.createElement('div');
      head.className = 'scribe-library-menu-head';
      head.textContent = 'Filter by';
      filterMenu.appendChild(head);
      /** @param {string} key */
      const enter = (key) => {
        filterMenuField = key;
        filterMenuFind = '';
        fillFilterMenu();
        /** @type {?HTMLElement} */ (filterMenu.querySelector('input') ?? filterMenu.querySelector('[role="menuitemcheckbox"]') ?? filterMenu.querySelector('.back'))?.focus();
      };
      for (const f of fields) {
        const n = fieldFilters.get(f.key)?.size ?? 0;
        filterMenuRow(filterMenu, f.label, {
          cls: 'plain', count: n || undefined, next: true, value: f.key,
        }, () => enter(f.key));
      }
      return;
    }
    filterMenuRow(filterMenu, field.label, { cls: 'back', back: true }, () => {
      filterMenuField = null;
      fillFilterMenu();
      /** @type {?HTMLElement} */ (filterMenu.querySelector(`[data-value="${CSS.escape(field.key)}"]`))?.focus();
    });
    if (field.kind === 'names' || field.kind === 'choices') {
      const find = document.createElement('input');
      find.type = 'text';
      find.className = 'scribe-library-menu-find';
      find.placeholder = `Find ${field.label.toLowerCase()}`;
      find.setAttribute('aria-label', find.placeholder);
      find.value = filterMenuFind;
      find.addEventListener('input', () => {
        filterMenuFind = find.value;
        fillValues();
      });
      filterMenu.appendChild(find);
    }
    const values = document.createElement('div');
    values.className = 'scribe-library-group-section';
    filterMenu.appendChild(values);
    const fillValues = () => {
      values.replaceChildren();
      const { counts, none } = valueCounts(field);
      const want = fieldFilters.get(field.key) ?? new Set();
      const q = filterMenuFind.trim().toLowerCase();
      const listed = orderValues(field, [...counts.keys()], counts).filter((v) => !q || v.toLowerCase().includes(q));
      /** @param {string} v @param {number} n */
      const valueRow = (v, n) => filterMenuRow(values, valueLabel(field, v), {
        role: 'menuitemcheckbox', on: want.has(v), count: n, value: v,
      }, () => {
        toggleFilter(field.key, v);
        fillValues();
        /** @type {?HTMLElement} */ (values.querySelector(`[data-value="${CSS.escape(v)}"]`))?.focus();
      });
      for (const v of listed) valueRow(v, counts.get(v) ?? 0);
      if (!q && (none || want.has(NO_VALUE))) valueRow(NO_VALUE, none);
      if (!values.childElementCount) {
        const empty = document.createElement('div');
        empty.className = 'scribe-library-menu-none';
        empty.textContent = q ? 'No matches' : 'No values yet';
        values.appendChild(empty);
      }
      if (want.size) {
        const sep = document.createElement('div');
        sep.className = 'scribe-library-menu-sep';
        values.appendChild(sep);
        filterMenuRow(values, 'Clear', {}, () => {
          fieldFilters.delete(field.key);
          afterFilterChange();
          fillValues();
          /** @type {?HTMLElement} */ (values.querySelector('[role="menuitemcheckbox"]') ?? filterMenu.querySelector('input') ?? filterMenu.querySelector('.back'))?.focus();
        });
      }
    };
    fillValues();
  };
  const filterDropdown = createDropdown({
    show: (anchor) => {
      filterMenuField = null;
      filterMenuFind = '';
      fillFilterMenu();
      if (anchor === filterBtn && form !== 'column') {
        if (filterMenu.parentElement !== filterWrap) filterWrap.appendChild(filterMenu);
        Object.assign(filterMenu.style, { left: '', top: '', right: '' });
      } else hostMenuUnder(filterMenu, anchor);
      filterMenu.style.display = '';
      return filterMenu;
    },
    hide: () => {
      filterMenu.style.display = 'none';
    },
    rows: '.scribe-library-menu-item',
  });
  filterDropdown.attachTrigger(filterBtn);
  filterDropdown.attachTrigger(filterLineMain);
  /** Fill the Sort menu's Group by section for the fields the open folder has. */
  const fillGroupMenu = () => {
    groupSection.replaceChildren();
    const fields = filterFields();
    if (!fields.length) return;
    const sep = document.createElement('div');
    sep.className = 'scribe-library-menu-sep';
    const head = document.createElement('div');
    head.className = 'scribe-library-menu-head';
    head.textContent = 'Group by';
    groupSection.append(sep, head);
    for (const { key, label } of [{ key: null, label: 'None' }, ...fields.map((f) => ({ key: f.key, label: f.label }))]) {
      const it = document.createElement('div');
      it.className = `scribe-library-menu-item${groupField === key ? ' on' : ''}`;
      it.setAttribute('role', 'menuitemradio');
      it.setAttribute('aria-checked', String(groupField === key));
      it.innerHTML = MENU_CHECK_SVG;
      it.appendChild(document.createTextNode(label));
      it.addEventListener('click', () => {
        sortDropdown.close();
        setGroupField(key);
      });
      groupSection.appendChild(it);
    }
  };
  /** Sync the funnel, the summary line and the scope switch to the filters. */
  const syncFilterUI = () => {
    const can = filterable();
    const on = can && fieldFiltersOn();
    const wasHidden = filterBtn.hidden;
    filterBtn.hidden = !can;
    filterBtn.classList.toggle('on', on);
    filterBtn.title = on ? `Filter: ${filterSummary()}` : 'Filter';
    filterBtn.setAttribute('aria-label', filterBtn.title);
    filterLine.hidden = !on;
    if (on) {
      filterLineText.textContent = filterSummary();
      filterLineMain.title = filterBtn.title;
    }
    if (on && currentDir && !searching()) {
      if (reachWrap.parentElement !== filterLine) filterLine.appendChild(reachWrap);
      syncReach('Filtering', 'filter');
      fitFilterReach();
    } else if (reachWrap.parentElement === filterLine) reachWrap.remove();
    if (!can && filterDropdown.isOpen()) filterDropdown.close();
    if (wasHidden === filterBtn.hidden) return;
    if (form === 'column') fitColBar();
    // The Finder bar caches control widths on its first fit, so unhiding the funnel requires reset() to re-measure.
    else if (finderBar && barSwapped) finderBar.reset();
  };
  filterLineClear.addEventListener('click', clearFilters);
  reachBtn.addEventListener('click', () => {
    if (fieldFiltersOn()) {
      filterAllFolders = !filterAllFolders;
      afterFilterChange();
      return;
    }
    searchAllFolders = !searchAllFolders;
    selectedPaths.clear();
    selAnchor = null;
    rerunContent();
    render();
  });
  /**
   * Update the reach control for the current folder scope.
   * @param {string} verb - Tooltip verb for the current scope, such as "Searching" or "Filtering".
   * @param {string} act - Tooltip verb for switching scope, such as "search" or "filter".
   */
  const syncReach = (verb, act) => {
    const here = !reachAll();
    const leaf = currentDir.split('/').pop() || currentDir;
    reachBtn.setAttribute('aria-pressed', String(here));
    reachIcon.innerHTML = slotIcon(here ? 'folderOpen16' : 'books16');
    reachIconAlt.innerHTML = slotIcon(here ? 'books16' : 'folderOpen16');
    reachWord.textContent = here ? 'Here' : 'All';
    reachWordAlt.textContent = here ? 'All' : 'Here';
    reachBtn.title = here ? `${verb} ${leaf} only — click to ${act} all documents` : `${verb} all documents — click to ${act} only ${leaf}`;
    reachBtn.setAttribute('aria-label', reachBtn.title);
  };
  /** Collapse the filter line's reach control to its icon when the filter summary overflows. */
  const fitFilterReach = () => {
    if (reachWrap.parentElement !== filterLine || filterLine.hidden) return;
    reachWrap.classList.remove('icon-only');
    if (filterLineText.scrollWidth > filterLineText.clientWidth) reachWrap.classList.add('icon-only');
  };

  /**
   * View identity of the last render.
   * A matching pass updates the existing cards and rows in place instead of rebuilding.
   */
  let lastRenderKey = '';
  /**
   * Band and empty-note structure of the last render.
   * A mismatch forces the rebuild path even when the view identity matches.
   */
  let lastRenderSig = '';
  /** @type {?() => void} */
  let listColsRefit = null;
  /** @type {?() => void} Called after list rows mount so columns can widen for newly visible cells. */
  let listRowsDrawn = null;

  /**
   * Order two documents as the lists show them under the active sort.
   * @param {import('./libraryStore.js').LibraryDocEntry} a
   * @param {import('./libraryStore.js').LibraryDocEntry} b
   * @param {string} titleA
   * @param {string} titleB
   */
  const compareListed = (a, b, titleA, titleB) => {
    let d = 0;
    if (sortMode === 'added') d = a.added - b.added;
    else if (sortMode === 'opened') d = a.lastOpened - b.lastOpened;
    else if (sortMode === 'pages') d = (a.pageCount || 0) - (b.pageCount || 0);
    else if (sortMode === 'size') d = (a.size || 0) - (b.size || 0);
    else if (sortMode === 'custom') {
      d = (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER);
    }
    if (d) return d * sortDir;
    const byTitle = nameCollator.compare(titleA, titleB);
    return sortMode === 'name' ? byTitle * sortDir : byTitle;
  };
  /**
   * Snapshot of the last `render()` call's sorted document list and counts.
   * `at` lazily maps each document path in `docs` to its index.
   * `listedOthers` holds the visible non-PDF files, and `listedDirs` holds folders matching the search query in scope.
   * During a search, `namesAll` and `namesHere` count name matches across the document library and the open subfolder.
   * @type {{docs: Array<[string, import('./libraryStore.js').LibraryDocEntry]>, at: ?Map<string, number>, entries: number, dirs: number, others: number,
   *   listedDirs: string[], listedOthers: string[], namesAll: number, namesHere: number}}
   */
  let lastListed = {
    docs: [], at: null, entries: 0, dirs: 0, others: 0, listedDirs: [], listedOthers: [], namesAll: 0, namesHere: 0,
  };
  /** @type {Set<string>} Document paths completed since the last redraw. */
  const changedPaths = new Set();

  /**
   * Render the document library view for the current mode and state.
   * @param {{revealSelection?: boolean}} [renderOpts] - `revealSelection` scrolls the previewed (or first selected) item into view, for returns from a doc tab.
   */
  const render = (renderOpts) => {
    syncClearTitle();
    // A rebuild mid-drag would pull the dragged card out from under the pointer.
    if (drag.deferRender()) return;
    // A rebuild also replaces the header a column divider is sizing.
    if (colDragActive) {
      colRenderPending = true;
      return;
    }
    // A rebuild would tear down a mounted rename editor mid-typing.
    // Every editor exit ends in a render, so nothing is lost by skipping this one.
    if (renameEditing) return;
    const revealSelection = !!(renderOpts && renderOpts.revealSelection);
    const reveal = () => {
      if (!revealSelection) return;
      // Recent and the just-added shelf repeat documents listed below them, so the document's own card or row is the one brought into view.
      /** @type {?ItemBand<unknown>} */
      let found = null;
      let at = -1;
      for (const own of [true, false]) {
        for (const band of bands) {
          if (found || (own && band.host.dataset.band !== 'main-grid' && band.host.dataset.band !== 'group-grid' && band.host.dataset.band !== 'rows')) continue;
          at = band.items.findIndex((item) => selectedPaths.has(band.pathOf(item)));
          if (at >= 0) found = band;
        }
      }
      if (!found || !found.cols) return;
      const { host } = found;
      const scroller = /** @type {HTMLElement} */ (host.closest('.scribe-library-rlist') || body);
      const headH = scroller.querySelector('.scribe-library-lhead')?.getBoundingClientRect().height ?? 0;
      const top = found.top + (found.tops ? found.tops[at] : Math.floor(at / found.cols) * found.pitch);
      const bottom = top + (found.tops ? found.tops[at + 1] - found.tops[at] : found.itemH);
      // scrollIntoView would also scroll the viewer root, which clips its overflow, and carry the toolbar and tab strip out of view with it.
      if (top < headH || bottom > scroller.clientHeight) {
        scroller.scrollTop += (top + bottom - headH - scroller.clientHeight) / 2;
        placeBands();
      }
      /** @type {?HTMLElement} */ (host.querySelector(`:scope > [data-key="${CSS.escape(found.keyOf(found.items[at]))}"]`))?.focus({ preventScroll: true });
    };

    const dirSet = new Set(manifest?.dirs ?? []);
    if (manifest && currentDir && !dirSet.has(currentDir)) {
      // The browsed folder can vanish when a rescan follows a delete made outside the app.
      currentDir = '';
    }
    syncFilterUI();
    syncBar();
    syncShowingUI();
    if (manifest) {
      for (const p of selectedPaths) {
        if (!manifest.docs[p] && !(p.endsWith('/') && dirSet.has(p.slice(0, -1))) && !(manifest.others ?? []).includes(p)) selectedPaths.delete(p);
      }
    }
    detailsSection.sync();
    const entries = manifest ? Object.entries(manifest.docs) : [];
    const filter = filterText.trim().toLowerCase();
    const flat = !!filter || fieldFiltersOn() || !!groupField;
    const shown = entries.filter(([relPath]) => browseListed(relPath));
    const titles = new Map(shown.map(([relPath]) => [relPath, titleOf(relPath)]));
    shown.sort(([pa, a], [pb, b]) => compareListed(a, b, /** @type {string} */ (titles.get(pa)), /** @type {string} */ (titles.get(pb))));
    const shownOthers = !showOthers || !manifest ? [] : (manifest.others ?? []).filter((p) => browseListed(p))
      .sort((a, b) => nameCollator.compare(a.split('/').pop() || a, b.split('/').pop() || b));
    const listedDirs = filter ? [...dirSet].filter((dir) => dir.toLowerCase().includes(filter) && inReach(dir)).sort((a, b) => nameCollator.compare(a, b) * (sortMode === 'name' ? sortDir : 1)) : [];
    let namesAll = 0;
    let namesHere = 0;
    if (filter) {
      for (const p of [...dirSet, ...Object.keys(manifest?.docs ?? {}), ...(showOthers ? manifest?.others ?? [] : [])]) {
        if (!p.toLowerCase().includes(filter) || (fieldFiltersOn() && !dirSet.has(p) && !passesFilters(p))) continue;
        namesAll++;
        if (!currentDir || p.startsWith(`${currentDir}/`)) namesHere++;
      }
    }
    lastListed = {
      docs: shown, at: null, entries: entries.length, dirs: dirSet.size, others: manifest?.others?.length ?? 0, listedDirs, listedOthers: shownOthers, namesAll, namesHere,
    };
    changedPaths.clear();
    const groupBy = groupField ? store?.details?.fields.find((f) => f.key === groupField) ?? null : null;
    listGroups = null;
    if (groupBy) {
      /** @type {Map<string, typeof shown>} */
      const byValue = new Map();
      /** @type {typeof shown} */
      const none = [];
      for (const pe of shown) {
        const values = fieldValuesOf(pe[0], groupBy);
        if (!values.length) none.push(pe);
        for (const v of values) {
          let docs = byValue.get(v);
          if (!docs) byValue.set(v, docs = []);
          docs.push(pe);
        }
      }
      listGroups = orderValues(groupBy, [...byValue.keys()]).map((v) => ({ key: v, label: v, docs: byValue.get(v) ?? [] }));
      if (none.length) listGroups.push({ key: NO_VALUE, label: valueLabel(groupBy, NO_VALUE), docs: none });
    }
    // During a content search, filterText holds the query rather than a filename filter, so shown holds only documents whose filenames contain it.
    if (!filterLine.hidden) filterLineCount.textContent = String(searching() ? allowedPaths().size : shown.length);
    const shownDirs = flat ? [] : [...dirSet].filter((dir) => {
      const cut = dir.lastIndexOf('/');
      return (cut < 0 ? '' : dir.slice(0, cut)) === currentDir;
    }).sort((a, b) => nameCollator.compare(a, b) * (sortMode === 'name' ? sortDir : 1));
    const recent = viewMode === 'grid' && currentDir === '' && !flat && sortMode !== 'opened'
      ? entries.filter(([, e]) => e.lastOpened > 0).sort(([, a], [, b]) => b.lastOpened - a.lastOpened).slice(0, 5)
      : [];
    justAdded = manifest ? justAdded.filter((a) => manifest.docs[a.relPath]) : [];
    const emptyLib = !!manifest && !entries.length && !dirSet.size && !shownOthers.length;
    let emptyNote = '';
    if (!shown.length && !shownOthers.length && fieldFiltersOn()) emptyNote = 'filter';
    else if (currentDir && !filter && !fieldFiltersOn() && ingest?.unreadable.has(currentDir)) emptyNote = 'unread';
    else if (currentDir && !shownDirs.length && !shown.length && !shownOthers.length) emptyNote = 'dir';
    syncSubBar();

    let renderKey;
    if (!store || !manifest) renderKey = 'wall';
    else if (storageOpen) renderKey = 'storage';
    else if (searching()) renderKey = 'results';
    else renderKey = `browse|${currentDir}|${viewMode}|${sortMode}|${sortDir}|${filter}|${filterKey()}`;
    const renderSig = emptyLib ? 'empty-lib'
      : `r${recent.length ? 1 : 0}d${shownDirs.length || vacatedHere() ? 1 : 0}v${vacatedDocHere() ? 1 : 0}m${shown.length ? 1 : 0}o${shownOthers.length ? 1 : 0}e${emptyNote}j${justAdded.map((a) => a.relPath).join('\u0000')}g${listGroups ? listGroups.map((g) => g.key).join('\u0000') : ''}`;

    // Updating in place preserves focus and an open Move prompt across measurement and indexing renders.
    if (renderKey === 'storage' && lastRenderKey === 'storage' && storageSheet && storageSheet.store === store && storageSheet.el.isConnected) {
      storageSheet.fill();
      syncColumnHead();
      return;
    }
    // Updating in place preserves an open context menu, focus, and scroll position across frequent indexing renders.
    if (store && manifest && !searching() && !storageOpen && !emptyLib
      && renderKey === lastRenderKey && renderSig === lastRenderSig) {
      /**
       * Update the item array of the band mounted on `host`.
       * @param {?Element} host
       * @param {unknown[]} items
       */
      const setItems = (host, items) => {
        const band = bands.find((b) => b.host === host);
        if (band) band.items = items;
      };
      setItems(body.querySelector('.scribe-library-grid.shelf'), justAdded);
      if (viewMode === 'grid') {
        /** @param {string} name */
        const band = (name) => /** @type {?HTMLElement} */(body.querySelector(`[data-band="${name}"]`));
        setItems(band('recent-grid'), recent);
        const dirLabel = band('folders-label');
        if (dirLabel) dirLabel.textContent = foldersLabel(shownDirs);
        setItems(band('folders-grid'), withVacated(shownDirs));
        const docLabel = band('docs-label');
        if (docLabel) docLabel.textContent = `Documents · ${shown.length}`;
        const mainGrid = band('main-grid');
        if (mainGrid) {
          setItems(mainGrid, withVacatedDoc(shown));
          drag.setMainGrid(mainGrid, shown.map(([p]) => p));
        }
        if (listGroups) {
          // renderKey and renderSig include foldedGroups and group keys, so existing headings match listGroups and grids match its unfolded groups in order.
          const labels = body.querySelectorAll('[data-band="group-label"] > .t');
          const grids = body.querySelectorAll('[data-band="group-grid"]');
          let gridAt = 0;
          listGroups.forEach((g, i) => {
            labels[i].textContent = `${g.label} · ${g.docs.length}`;
            if (!foldedGroups.has(g.key)) setItems(grids[gridAt++], g.docs);
          });
        }
        setItems(band('others-grid'), shownOthers);
      } else {
        setItems(body.querySelector('[data-band="rows"]'), listItems(shownDirs, shown, shownOthers));
      }
      syncBacklog();
      placeBands(true);
      if (viewMode !== 'grid') listColsRefit?.();
      reveal();
      return;
    }

    lastRenderKey = renderKey;
    lastRenderSig = renderSig;
    listColsRefit = null;
    listRowsDrawn = null;
    bands = [];
    pins.clear();
    // The teardown below destroys any card the open menu is anchored to.
    closeCardMenu();
    colsDropdown.close();
    // The retained results view snapshots its scroll state before the detach below, so a reattach can restore it.
    results.snapshot();
    body.textContent = '';
    body.classList.remove('results-mode', 'list-mode', 'grid-mode');
    if (store && manifest && !searching() && !storageOpen && viewMode === 'grid') {
      body.classList.add('grid-mode');
    }
    if (!searching()) results.dispose();
    syncColumnHead();
    if (!store || !manifest) {
      // Only the document library shows a start screen when no folder is connected.
      if (!isLibrary) return;
      const sheet = document.createElement('div');
      sheet.className = 'scribe-library-sheet';
      const acts = document.createElement('div');
      acts.className = 'scribe-library-sheet-acts';
      const openAct = document.createElement('button');
      openAct.type = 'button';
      openAct.className = 'scribe-library-sheet-act';
      openAct.innerHTML = `<div class="t"><span class="ic">${FILE_16_SVG}</span><span>Open…</span><span class="kbd"></span></div>`
        + '<div class="d">A PDF or a scanned document. Text in scans is recognized, so you can search and copy it.</div>';
      /** @type {HTMLElement} */ (openAct.querySelector('.kbd')).textContent = shortcutLabel('O');
      openAct.addEventListener('click', () => viewer.runMenuCommand('open'));
      const folderAct = document.createElement('button');
      folderAct.type = 'button';
      folderAct.className = 'scribe-library-sheet-act';
      folderAct.innerHTML = `<div class="t"><span class="ic">${FOLDER_SVG}</span><span>Open Folder…</span></div>`
        + '<div class="d">Browse and search every PDF in a folder on this computer. Nothing is copied or moved.</div>';
      folderAct.addEventListener('click', () => openFolder());
      acts.append(openAct, folderAct);
      sheet.appendChild(acts);
      const recentAll = viewer._recents.list();
      const recentRows = [...recentAll.filter((e) => e.kind === 'folder').slice(0, 3), ...recentAll.filter((e) => e.kind === 'file').slice(0, 5)];
      if (recentRows.length) {
        const list = document.createElement('div');
        list.className = 'scribe-library-recent';
        list.innerHTML = '<div class="h">Recent</div>';
        recentRows.forEach((entry, i) => {
          const elsewhere = entry.kind === 'folder' && !!entry.id && viewer._foldersOpenElsewhere.includes(entry.id);
          const row = document.createElement('div');
          row.className = 'r';
          row.role = 'button';
          row.tabIndex = 0;
          row.innerHTML = `<span class="fi">${entry.kind === 'file' ? FILE_16_SVG : elsewhere ? FOLDER_ELSEWHERE_SVG : FOLDER_SVG}</span><span class="n"></span><span class="p"></span>`
            + '<button type="button" class="x" title="Remove from Recent" aria-label="Remove from Recent">×</button>';
          /** @type {HTMLElement} */ (row.querySelector('.n')).textContent = entry.label;
          /** @type {HTMLElement} */ (row.querySelector('.p')).textContent = entry.dir;
          row.title = entry.dir ? `${entry.dir}/${entry.label}` : entry.label;
          const open = () => (elsewhere ? shell?.focusFolderWindow?.(entry.id) : entry.open());
          /** @param {boolean} fromKeyboard */
          const remove = async (fromKeyboard) => {
            if (row.classList.contains('leaving')) return;
            // Asked before the row starts to leave, so a cancel leaves it in place.
            if (entry.confirm && !(await entry.confirm())) return;
            if (!row.isConnected || row.classList.contains('leaving')) return;
            recentExit = exitRecentRow(row).then(() => { recentExit = null; });
            if (fromKeyboard) {
              recentFocusIndex = i;
              const left = /** @type {HTMLElement[]} */ ([...list.querySelectorAll('.r:not(.leaving)')]);
              (left[i] ?? left[left.length - 1])?.focus({ preventScroll: true });
            }
            entry.remove();
          };
          row.addEventListener('click', open);
          row.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open();
            } else if (e.key === 'Delete' || e.key === 'Backspace') {
              e.preventDefault();
              remove(true);
            }
          });
          row.querySelector('.x').addEventListener('click', (e) => {
            e.stopPropagation();
            remove(false);
          });
          list.appendChild(row);
        });
        sheet.appendChild(list);
      }
      const hint = document.createElement('div');
      hint.className = 'scribe-library-sheet-hint';
      hint.textContent = 'or drop a file here';
      sheet.appendChild(hint);
      body.appendChild(sheet);
      if (recentFocusIndex >= 0) {
        // A removal from the keyboard keeps the focus in the list, on the row that took the removed one's place.
        const rows = sheet.querySelectorAll('.scribe-library-recent .r');
        const next = /** @type {?HTMLElement} */ (rows[Math.min(recentFocusIndex, rows.length - 1)] ?? null);
        recentFocusIndex = -1;
        if (next) next.focus({ preventScroll: true });
      }
      if (!document.activeElement || document.activeElement === document.body) {
        openAct.focus(/** @type {FocusOptions} */({ preventScroll: true, focusVisible: false }));
      }
      return;
    }

    if (storageOpen) {
      body.appendChild(buildStorageSheet());
      return;
    }

    if (searching()) {
      body.classList.add('results-mode');
      // Keep the same searchAnswer reference when inputs are unchanged so results.render() reattaches its cached DOM during indexing redraws.
      const namesKey = `${listedDirs.join('\n')}\u0001${shown.map(([p]) => p).join('\n')}\u0001${shownOthers.join('\n')}`;
      const key = [filter, searchTab, reachAll() ? 1 : 0, currentDir, filterKey(), contentSearch.version, namesKey].join('\u0002');
      if (!searchAnswer || searchAnswer.key !== key) {
        searchAnswer = {
          key, query: filterText.trim(), tab: searchTab, listed: { dirs: listedDirs, docs: shown, others: shownOthers }, content: contentShown(),
        };
      }
      results.render();
      return;
    }

    if (emptyLib) {
      if (!ingest?.walked) return;
      const empty = document.createElement('div');
      empty.className = 'scribe-library-empty';
      empty.textContent = opts.emptyText ?? 'No PDFs in this folder yet. Drop files here or use “New › Add PDFs”.';
      body.appendChild(empty);
      return;
    }

    if (justAdded.length) {
      const shelfLabel = document.createElement('div');
      shelfLabel.className = 'scribe-library-shelf-label';
      const shelfHead = document.createElement('span');
      shelfHead.className = 'h';
      shelfHead.textContent = `Just added · ${justAdded.length}`;
      const shelfNote = document.createElement('span');
      shelfNote.className = 'note';
      const froms = [...new Set(justAdded.map((a) => a.from).filter(Boolean))];
      shelfNote.textContent = `Copied into this folder${froms.length === 1 ? ` from ${froms[0]}` : ''}. ${justAdded.length === 1 ? 'The original stays where it was.' : 'The originals stay where they were.'}`;
      const shelfDone = document.createElement('button');
      shelfDone.type = 'button';
      shelfDone.className = 'done';
      shelfDone.textContent = 'Done';
      shelfDone.addEventListener('click', () => {
        justAdded = [];
        render();
      });
      shelfLabel.append(shelfHead, shelfNote, shelfDone);
      body.appendChild(shelfLabel);
      const shelfGrid = document.createElement('div');
      shelfGrid.className = 'scribe-library-grid shelf';
      addBand(shelfGrid, justAdded, (a) => a.relPath, (a) => a.relPath, ({ relPath }) => {
        const card = buildCard(relPath, manifest.docs[relPath]);
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'shelf-act';
        removeBtn.textContent = 'Remove from folder';
        removeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          removeJustAdded(relPath);
        });
        card.querySelector('.body')?.appendChild(removeBtn);
        return card;
      }, (card, { relPath }) => updateCard(card, relPath, manifest.docs[relPath]));
      body.appendChild(shelfGrid);
    }

    if (viewMode === 'list' || viewMode === 'compact') {
      drag.setMainGrid(null, []);
      const host = renderList(shownDirs, shown, shownOthers);
      if (emptyNote) host.appendChild(buildEmptyNote(emptyNote));
      syncBacklog();
      placeBands();
      reveal();
      return;
    }

    if (recent.length) {
      const label = document.createElement('div');
      label.className = 'scribe-library-section-label';
      label.dataset.band = 'recent-label';
      label.textContent = 'Recent';
      body.appendChild(label);
      const grid = document.createElement('div');
      grid.className = 'scribe-library-grid';
      grid.dataset.band = 'recent-grid';
      addBand(grid, recent, ([p]) => p, ([p]) => p, ([p, e]) => buildCard(p, manifest.docs[p] ?? e), (node, [p, e]) => updateCard(node, p, manifest.docs[p] ?? e));
      body.appendChild(grid);
      // With folders present, the branch below labels the document grid itself.
      if (!shownDirs.length) {
        const allLabel = document.createElement('div');
        allLabel.className = 'scribe-library-section-label';
        allLabel.dataset.band = 'all-label';
        allLabel.textContent = 'All documents';
        body.appendChild(allLabel);
      }
    }

    if (shownDirs.length || vacatedHere()) {
      const dirLabel = document.createElement('div');
      dirLabel.className = 'scribe-library-section-label';
      dirLabel.dataset.band = 'folders-label';
      dirLabel.textContent = foldersLabel(shownDirs);
      body.appendChild(dirLabel);
      const dirGrid = document.createElement('div');
      dirGrid.className = 'scribe-library-grid folders';
      dirGrid.dataset.band = 'folders-grid';
      addBand(dirGrid, withVacated(shownDirs), (d) => (d === VACATED ? VACATED : `${d}/`), (d) => (d === VACATED ? '' : `${d}/`), (d) => (d === VACATED ? buildVacatedCard() : buildFolderCard(d)), (node, d) => {
        if (d === VACATED) return;
        // A started drag defers renders, so it is safe to clear stale .drop classes here.
        // updateFolderCard also runs from post-drop timers while a later drag may be hovering the folder.
        node.classList.toggle('drop', landings.has(d));
        updateFolderCard(node, d);
      });
      body.appendChild(dirGrid);
      if (shown.length) {
        const docLabel = document.createElement('div');
        docLabel.className = 'scribe-library-section-label';
        docLabel.dataset.band = 'docs-label';
        docLabel.textContent = `Documents · ${shown.length}`;
        body.appendChild(docLabel);
      }
    }
    if (listGroups) {
      for (const g of listGroups) {
        body.appendChild(buildGroupHeading(g, false));
        if (foldedGroups.has(g.key)) continue;
        const groupGrid = document.createElement('div');
        groupGrid.className = 'scribe-library-grid main';
        groupGrid.dataset.band = 'group-grid';
        addBand(groupGrid, g.docs, ([p]) => p, ([p]) => p, ([p, e]) => buildCard(p, manifest.docs[p] ?? e, false), (node, [p, e]) => updateCard(node, p, manifest.docs[p] ?? e));
        body.appendChild(groupGrid);
      }
      drag.setMainGrid(null, []);
    } else {
      const grid = document.createElement('div');
      grid.className = 'scribe-library-grid main';
      grid.dataset.band = 'main-grid';
      addBand(grid, withVacatedDoc(shown), (item) => (typeof item === 'string' ? VACATED : item[0]), (item) => (typeof item === 'string' ? '' : item[0]),
        (item) => (typeof item === 'string' ? buildVacatedDocCard() : buildCard(item[0], manifest.docs[item[0]] ?? item[1], !flat)),
        (node, item) => { if (typeof item !== 'string') updateCard(node, item[0], manifest.docs[item[0]] ?? item[1]); });
      body.appendChild(grid);
      drag.setMainGrid(grid, shown.map(([p]) => p));
    }
    if (emptyNote) body.appendChild(buildEmptyNote(emptyNote));
    if (shownOthers.length) {
      // The main grid's drag-reorder math indexes its children against gridPaths, so these cards need a grid of their own.
      const otherLabel = document.createElement('div');
      otherLabel.className = 'scribe-library-section-label';
      otherLabel.dataset.band = 'others-label';
      otherLabel.textContent = 'Other files';
      body.appendChild(otherLabel);
      const otherGrid = document.createElement('div');
      otherGrid.className = 'scribe-library-grid';
      otherGrid.dataset.band = 'others-grid';
      addBand(otherGrid, shownOthers, (p) => p, (p) => p, (p) => buildOtherCard(p), null);
      body.appendChild(otherGrid);
    }
    syncBacklog();
    placeBands();
    reveal();
  };

  /** Restyle every visible card and list row to the selection set. */
  const syncSelectionUI = () => {
    for (const el of body.querySelectorAll('.scribe-library-card, .scribe-library-row')) {
      el.classList.toggle('selected', selectedPaths.has(/** @type {HTMLElement} */(el).dataset.relPath ?? ''));
    }
    detailsSection.sync();
  };

  /** Mark the card and row of each document on screen. */
  const syncShowingUI = () => {
    showingPaths.clear();
    if (manifest && !(visible && form === 'full')) {
      for (const tab of viewer._tabs) {
        if (!ownsTab(tab) || !tab.doc || !viewer._viewerShowing(tab.doc)) continue;
        const relPath = tabRelPath(tab);
        if (relPath && manifest.docs[relPath]) showingPaths.add(relPath);
      }
    }
    for (const el of body.querySelectorAll('.scribe-library-card:not(.folder), .scribe-library-row:not(.folder)')) {
      el.classList.toggle('showing', showingPaths.has(/** @type {HTMLElement} */(el).dataset.relPath ?? ''));
    }
  };

  const SELECTION_KEEP_SELECTOR = '.scribe-library-card, .scribe-library-row, .scribe-library-lhead, .scribe-library-backlog, button, input, select';
  body.addEventListener('click', (e) => {
    if (drag.clickSuppressed()) return;
    if (/** @type {Element} */ (e.target).closest(SELECTION_KEEP_SELECTOR)) return;
    if (!selectedPaths.size) return;
    selectedPaths.clear();
    selAnchor = null;
    syncSelectionUI();
  });

  const MARQUEE_THRESHOLD = 4;
  const MARQUEE_EDGE = 36;
  const MARQUEE_SPEED = 14;
  const marqueeElem = document.createElement('div');
  marqueeElem.className = 'scribe-library-marquee';
  /** @type {?{originX: number, originY: number, base: Set<string>, started: boolean, lastX: number, lastY: number, autoDir: number, rafId: number}} */
  let marquee = null;

  /**
   * Grow the band to (curX, curY) and select every card it touches.
   * curX/curY are in the body's content space, so the band and its selection track the cards as the body auto-scrolls under a held pointer.
   * @param {number} curX
   * @param {number} curY
   */
  const updateMarquee = (curX, curY) => {
    if (!marquee) return;
    const l = Math.min(marquee.originX, curX);
    const r = Math.max(marquee.originX, curX);
    const t = Math.min(marquee.originY, curY);
    const b = Math.max(marquee.originY, curY);
    marqueeElem.style.left = `${l}px`;
    marqueeElem.style.top = `${t}px`;
    marqueeElem.style.width = `${r - l}px`;
    marqueeElem.style.height = `${b - t}px`;
    selectedPaths.clear();
    for (const p of marquee.base) selectedPaths.add(p);
    // Hit-test from band geometry rather than mounted elements so auto-scrolling a marquee keeps unmounted cards selected.
    const bodyRect = body.getBoundingClientRect();
    for (const band of bands) {
      if (!band.cols || band.tops) continue;
      const hostRect = band.host.getBoundingClientRect();
      const left0 = hostRect.left - bodyRect.left + band.left0;
      const top0 = hostRect.top - bodyRect.top + body.scrollTop;
      const rows = Math.ceil(band.items.length / band.cols);
      const firstRow = Math.max(0, Math.floor((t - top0 - band.itemH) / band.pitch) + 1);
      const lastRow = Math.min(rows - 1, Math.ceil((b - top0) / band.pitch) - 1);
      for (let row = firstRow; row <= lastRow; row++) {
        for (let col = 0; col < band.cols; col++) {
          const left = left0 + col * band.colPitch;
          const item = band.items[row * band.cols + col];
          if (item !== undefined && left < r && left + band.itemW > l) {
            const path = band.pathOf(item);
            if (path) selectedPaths.add(path);
          }
        }
      }
    }
    syncSelectionUI();
  };

  const marqueeAutoScroll = () => {
    if (!marquee || !marquee.started || marquee.autoDir === 0) { if (marquee) marquee.rafId = 0; return; }
    const max = body.scrollHeight - body.clientHeight;
    const next = Math.max(0, Math.min(max, body.scrollTop + marquee.autoDir * MARQUEE_SPEED));
    if (next !== body.scrollTop) {
      body.scrollTop = next;
      const rect = body.getBoundingClientRect();
      updateMarquee(Math.max(0, Math.min(body.clientWidth, marquee.lastX - rect.left)), marquee.lastY - rect.top + body.scrollTop);
      if (next === 0 || next === max) marquee.autoDir = 0;
    }
    marquee.rafId = marquee.autoDir !== 0 ? requestAnimationFrame(marqueeAutoScroll) : 0;
  };

  /** @param {PointerEvent} e */
  const onMarqueeMove = (e) => {
    if (!marquee) return;
    marquee.lastX = e.clientX;
    marquee.lastY = e.clientY;
    const rect = body.getBoundingClientRect();
    const curX = Math.max(0, Math.min(body.clientWidth, e.clientX - rect.left));
    const curY = e.clientY - rect.top + body.scrollTop;
    if (!marquee.started) {
      if (Math.abs(curX - marquee.originX) + Math.abs(curY - marquee.originY) < MARQUEE_THRESHOLD) return;
      marquee.started = true;
    }
    e.preventDefault();
    // A render mid-band rebuilds the body, so the band is put back whenever it has been swept away.
    if (!marqueeElem.isConnected) body.appendChild(marqueeElem);
    updateMarquee(curX, curY);
    const nearTop = e.clientY < rect.top + MARQUEE_EDGE && body.scrollTop > 0;
    const nearBottom = e.clientY > rect.bottom - MARQUEE_EDGE && body.scrollTop < body.scrollHeight - body.clientHeight;
    marquee.autoDir = nearTop ? -1 : (nearBottom ? 1 : 0);
    if (marquee.autoDir !== 0 && !marquee.rafId) marquee.rafId = requestAnimationFrame(marqueeAutoScroll);
  };

  const onMarqueeUp = () => {
    window.removeEventListener('pointermove', onMarqueeMove);
    window.removeEventListener('pointerup', onMarqueeUp);
    window.removeEventListener('pointercancel', onMarqueeUp);
    const m = marquee;
    marquee = null;
    if (!m) return;
    if (m.rafId) cancelAnimationFrame(m.rafId);
    if (!m.started) return;
    marqueeElem.remove();
    drag.suppressClick();
    selAnchor = bands.flatMap((band) => band.items.map(band.pathOf)).find((p) => p && selectedPaths.has(p)) ?? null;
  };

  body.addEventListener('pointerdown', (e) => {
    // On touch, a drag in the empty space scrolls the grid.
    if (e.pointerType === 'touch') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (viewMode !== 'grid' || searching() || storageOpen || drag.active()) return;
    if (e.target instanceof Element && e.target.closest(`${SELECTION_KEEP_SELECTOR}, .scribe-library-recent`)) return;
    const rect = body.getBoundingClientRect();
    // clientWidth excludes the scrollbar, so a press at or beyond it is on the scrollbar.
    if (e.clientX - rect.left >= body.clientWidth) return;
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    marquee = {
      originX: Math.max(0, Math.min(body.clientWidth, e.clientX - rect.left)),
      originY: e.clientY - rect.top + body.scrollTop,
      base: additive ? new Set(selectedPaths) : new Set(),
      started: false,
      lastX: e.clientX,
      lastY: e.clientY,
      autoDir: 0,
      rafId: 0,
    };
    window.addEventListener('pointermove', onMarqueeMove);
    window.addEventListener('pointerup', onMarqueeUp);
    window.addEventListener('pointercancel', onMarqueeUp);
  });

  /**
   * Apply the Pages-view click-selection rules to the item at `relPath`.
   * @param {MouseEvent} e
   * @param {string} relPath
   * @param {string[]} paths - The clicked item's siblings in display order, for Shift ranges.
   */
  const applyClickSelection = (e, relPath, paths) => {
    if (e.shiftKey && selAnchor !== null) {
      const ai = paths.indexOf(selAnchor);
      const ci = paths.indexOf(relPath);
      selectedPaths.clear();
      if (ai >= 0 && ci >= 0) {
        for (let i = Math.min(ai, ci); i <= Math.max(ai, ci); i++) selectedPaths.add(paths[i]);
      } else {
        selectedPaths.add(relPath);
        selAnchor = relPath;
      }
    } else if (e.ctrlKey || e.metaKey) {
      if (selectedPaths.has(relPath)) selectedPaths.delete(relPath);
      else selectedPaths.add(relPath);
      selAnchor = relPath;
    } else {
      selectedPaths.clear();
      selectedPaths.add(relPath);
      selAnchor = relPath;
    }
    syncSelectionUI();
  };

  /** @type {Array<{img: HTMLImageElement, hash: string}>} The images waiting for a cover to be read, the newest last. */
  const coverWaits = [];
  let coverLoads = 0;
  /** How many covers are read from the store at a time. */
  const COVER_LOADS = 8;
  /** Load queued cover thumbnails newest-first so visible items resolve ahead of scrolled-past ones. */
  const loadCovers = () => {
    while (coverLoads < COVER_LOADS && coverWaits.length) {
      const { img, hash } = /** @type {{img: HTMLImageElement, hash: string}} */ (coverWaits.pop());
      if (destroyed || !img.isConnected || img.dataset.cover !== hash) continue;
      coverLoads++;
      sessions.cover(hash).then((url) => {
        if (!destroyed && url && img.dataset.cover === hash && img.src !== url) img.src = url;
      }).catch(() => { }).finally(() => {
        coverLoads--;
        loadCovers();
      });
    }
  };
  /**
   * Point `img` at the thumbnail for `entry`, loading it from the store on first use.
   * @param {HTMLImageElement} img
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const setThumbSrc = (img, entry) => {
    const { hash } = entry;
    if (!hash) return;
    img.dataset.cover = hash;
    const cachedUrl = sessions.coverUrlNow(hash);
    if (cachedUrl) {
      // Re-assigning the same src reloads from an object URL that may since have been revoked, blanking the cover.
      if (img.src !== cachedUrl) img.src = cachedUrl;
      return;
    }
    coverWaits.push({ img, hash });
    // Defer until after the caller attaches the newly built card or row, since loadCovers skips disconnected images.
    if (coverWaits.length === 1) window.setTimeout(loadCovers, 0);
  };
  sessions.coverListeners.add((hash, url) => {
    for (const img of /** @type {NodeListOf<HTMLImageElement>} */ (surface.querySelectorAll(`img[data-cover="${hash}"]`))) img.src = url;
  });
  sessions.coversShown = () => new Set([...document.querySelectorAll('img[data-cover]')].map((img) => /** @type {HTMLElement} */ (img).dataset.cover ?? ''));

  /**
   * Sync `host`'s children to `items` in display order, reusing any child whose `data-key` matches instead of recreating it.
   * Reuse keeps a node's identity, so `update` must refresh everything content-derived.
   * @template T
   * @param {HTMLElement} host
   * @param {T[]} items
   * @param {(item: T) => string} keyOf
   * @param {(item: T) => HTMLElement} build
   * @param {?((node: HTMLElement, item: T) => void)} update
   */
  const syncKeyedChildren = (host, items, keyOf, build, update) => {
    const byKey = new Map();
    for (const el of [...host.children]) {
      const key = /** @type {HTMLElement} */ (el).dataset.key;
      if (key !== undefined) byKey.set(key, el);
      else if (!el.classList.contains('scribe-library-insert-line')) el.remove();
    }
    // Remove dropped nodes first so kept nodes stay aligned with `cursor` and skip `insertBefore`.
    // Re-inserting an existing node drops focus and restarts its CSS transitions.
    const keys = items.map(keyOf);
    const keep = new Set(keys);
    for (const [key, el] of byKey) {
      if (!keep.has(key)) {
        el.remove();
        byKey.delete(key);
      }
    }
    let cursor = host.firstElementChild;
    for (let i = 0; i < items.length; i++) {
      while (cursor && /** @type {HTMLElement} */ (cursor).dataset.key === undefined) cursor = cursor.nextElementSibling;
      const node = /** @type {?HTMLElement} */ (byKey.get(keys[i]));
      if (!node) host.insertBefore(build(items[i]), cursor);
      else {
        update?.(node, items[i]);
        if (node === cursor) cursor = node.nextElementSibling;
        else host.insertBefore(node, cursor);
      }
    }
  };

  /**
   * A stretch of the page that holds elements only for the items near the viewport.
   * `items` is the whole stretch in display order, which selection, the marquee and drags read.
   * @template T
   * @typedef {Object} ItemBand
   * @property {HTMLElement} host
   * @property {T[]} items
   * @property {(item: T) => string} keyOf
   * @property {(item: T) => string} pathOf - The path selection holds the item by, or '' for an item that cannot be selected.
   * @property {(item: T) => HTMLElement} build
   * @property {?((node: HTMLElement, item: T) => void)} update
   * @property {?((item: T) => boolean)} heading - In a list, whether an item is a heading, which is not as tall as a row. Null for a grid.
   * @property {number} cols - Items per row, or 0 until the band is measured.
   * @property {number} pitch - From one row's top to the next.
   * @property {number} itemH
   * @property {number} itemW
   * @property {number} left0 - The first column's left edge inside the host.
   * @property {number} colPitch - From one column's left edge to the next.
   * @property {number} headH - A heading's height, in a list.
   * @property {?Float64Array} tops - In a list, each item's top inside the host, with the band's height last.
   * @property {number} first - The first item with an element.
   * @property {number} last - The last item with an element, or -1 when none has one.
   * @property {number} top - Where the host's top sits against the top of its scroller's viewport, as of the last placement.
   */
  /** @type {ItemBand<unknown>[]} The bands of the last render, in page order. */
  let bands = [];
  /** How far past the viewport a band keeps elements. */
  const BAND_OVERSCAN_PX = 600;
  /** How many items a band draws while the view is hidden and nothing can be measured. */
  const BAND_UNMEASURED_ITEMS = 60;
  /**
   * Scroll anchor recording what sits on the vertical center line of a scroller's viewport.
   * `item` is the index of the item or row start on that line, and `frac` is how far into the row it falls.
   * `above` is the pixel distance above `band` when the center line falls before the band starts.
   * `mid` is the center line's distance from the viewport top when recorded.
   * Restore reuses `mid` so a height-only resize does not scroll.
   * `null` means no anchor when the scroller is at the top or past every band.
   * @typedef {{band: ItemBand<unknown>, item: number, frac: number, mid: number} | {band: ItemBand<unknown>, above: number, mid: number} | null} ScrollPin
   */
  /** @type {Map<HTMLElement, {pin: ScrollPin, at: number}>} Each scroller's pin and the scroll offset it was taken at or restored to. */
  const pins = new Map();
  /**
   * Update the scroll pin for each scroller whose scroll offset changed externally.
   * Leaves existing pins intact for hidden or unmeasured scrollers so hiding the document library view does not clear them.
   */
  const pinMoved = () => {
    for (const scroller of new Set(bands.map((band) => /** @type {HTMLElement} */ (band.host.closest('.scribe-library-rlist') ?? body)))) {
      const at = scroller.scrollTop;
      const held = pins.get(scroller);
      if (held && Math.abs(held.at - at) < 0.5) continue;
      const own = bands.filter((band) => band.cols && band.items.length && (band.host.closest('.scribe-library-rlist') ?? body) === scroller);
      if (!own.length || !scroller.clientHeight) continue;
      /** @type {ScrollPin} */
      let pin = null;
      if (at > 0) {
        const half = scroller.clientHeight / 2;
        const line = scroller.getBoundingClientRect().top + half;
        for (const band of own) {
          const rect = band.host.getBoundingClientRect();
          const y = line - rect.top;
          if (y < 0) {
            pin = { band, above: -y, mid: half };
            break;
          }
          if (y >= rect.height) continue;
          if (band.tops) {
            let lo = 0;
            let hi = band.items.length - 1;
            while (lo < hi) {
              const mid = (lo + hi + 1) >> 1;
              if (band.tops[mid] <= y) lo = mid;
              else hi = mid - 1;
            }
            const h = band.tops[lo + 1] - band.tops[lo];
            pin = { band, item: lo, frac: h ? (y - band.tops[lo]) / h : 0, mid: half };
          } else {
            // Measure a rendered card when one exists because a stale cached pitch, such as after a font loads, picks the wrong row.
            const lead = /** @type {?HTMLElement} */ (band.host.querySelector(':scope > [data-key]'));
            const leadRect = lead?.getBoundingClientRect();
            const live = leadRect ? leadRect.height + band.pitch - band.itemH : band.pitch;
            const leadRow = leadRect ? Math.floor(band.first / band.cols) : 0;
            const leadTop = leadRect ? leadRect.top - rect.top : 0;
            const row = Math.max(0, Math.min(Math.ceil(band.items.length / band.cols) - 1, leadRow + Math.floor((y - leadTop) / live)));
            pin = { band, item: row * band.cols, frac: (y - leadTop - (row - leadRow) * live) / live, mid: half };
          }
          break;
        }
      }
      pins.set(scroller, { pin, at });
    }
  };

  /**
   * Register a band of the page being built.
   * @template T
   * @param {HTMLElement} host
   * @param {T[]} items
   * @param {(item: T) => string} keyOf
   * @param {(item: T) => string} pathOf
   * @param {(item: T) => HTMLElement} build
   * @param {?((node: HTMLElement, item: T) => void)} update
   * @param {?((item: T) => boolean)} [heading]
   */
  const addBand = (host, items, keyOf, pathOf, build, update, heading = null) => {
    bands.push({
      host, items, keyOf, pathOf, build, update, heading, cols: 0, pitch: 0, itemH: 0, itemW: 0, left0: 0, colPitch: 0, headH: 0, tops: null, first: 0, last: -1, top: 0,
    });
  };

  /** Hidden focus target that retains keyboard focus within the view while the focused item is scrolled out of the DOM. */
  const focusHold = document.createElement('div');
  focusHold.className = 'scribe-library-focus-hold';
  focusHold.tabIndex = -1;
  surface.appendChild(focusHold);
  /** @type {?{host: HTMLElement, key: string}} The item whose focus `focusHold` keeps. */
  let heldFocus = null;

  /** Whether `dirStatsOf` should batch-compute and reuse `dirStatsAll` across the current pass. */
  let tallying = false;
  /** @type {?Map<string, DirStats>} Every folder's tallies, while `tallying`. */
  let dirStatsAll = null;

  /**
   * Give each band the elements of the items near its scroller's viewport and take away the rest.
   * @param {boolean} [refresh] - Also refresh the elements that stay, from their items.
   */
  const placeBands = (refresh = false) => {
    if (renameEditing && !refresh) return;
    pinMoved();
    tallying = true;
    try {
      /** @type {Set<ItemBand<unknown>>} Bands that had a sample element appended for measurement. */
      const sampled = new Set();
      for (const band of bands) {
        if (!band.items.length) continue;
        const { host } = band;
        const { heading } = band;
        let sample = /** @type {?HTMLElement} */ ([...host.children]
          .find((el) => /** @type {HTMLElement} */ (el).dataset.key !== undefined && !el.classList.contains('scribe-library-lgroup')) ?? null);
        if (band.cols) {
          // Card height can change without a width change, for example when a font loads.
          // List rows have fixed heights.
          if (band.tops || !sample || Math.abs(sample.getBoundingClientRect().height - band.itemH) < 0.5) continue;
          band.cols = 0;
        }
        if (!sample) {
          sample = host.appendChild(band.build(band.items[heading ? Math.max(0, band.items.findIndex((item) => !heading(item))) : 0]));
          sampled.add(band);
        }
        const style = getComputedStyle(host);
        const tracks = style.display === 'grid' ? style.gridTemplateColumns.split(' ').filter(Boolean) : [];
        const rect = sample.getBoundingClientRect();
        if (!rect.height) continue;
        const gapX = parseFloat(style.columnGap) || 0;
        band.itemH = rect.height;
        band.itemW = rect.width;
        band.pitch = rect.height + (tracks.length ? parseFloat(style.rowGap) || 0 : 0);
        band.colPitch = tracks.length ? parseFloat(tracks[0]) + gapX : 0;
        band.left0 = style.justifyContent === 'center' ? Math.max(0, (host.clientWidth - tracks.length * band.colPitch + gapX) / 2) : 0;
        if (band.heading) {
          const probe = document.createElement('div');
          probe.className = 'scribe-library-lgroup';
          host.appendChild(probe);
          band.headH = probe.getBoundingClientRect().height;
          probe.remove();
        }
        band.cols = Math.max(1, tracks.length);
      }
      // Size every band before reading viewport offsets so earlier bands position the ones below them without interleaved reflows.
      for (const band of bands) {
        const { host, items } = band;
        if (!band.cols) {
          host.style.height = '';
          continue;
        }
        if (band.heading) {
          band.tops = new Float64Array(items.length + 1);
          for (let i = 0; i < items.length; i++) band.tops[i + 1] = band.tops[i] + (band.heading(items[i]) ? band.headH : band.itemH);
          host.style.height = `${band.tops[items.length]}px`;
        } else {
          host.style.height = items.length ? `${Math.ceil(items.length / band.cols) * band.pitch - (band.pitch - band.itemH)}px` : '';
        }
      }
      for (const [scroller, held] of pins) {
        const { pin } = held;
        if (!pin || !pin.band.cols || !scroller.clientHeight || !bands.includes(pin.band)) continue;
        const { band } = pin;
        const hostTop = band.host.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        let target;
        if ('above' in pin) target = hostTop - pin.above - pin.mid;
        else if (!band.items.length) continue;
        else {
          const item = Math.min(pin.item, band.items.length - 1);
          target = (band.tops ? hostTop + band.tops[item] + pin.frac * (band.tops[item + 1] - band.tops[item])
            : hostTop + (Math.floor(item / band.cols) + pin.frac) * band.pitch) - pin.mid;
        }
        if (Math.abs(target - scroller.scrollTop) < 0.5) continue;
        scroller.scrollTop = target;
        held.at = scroller.scrollTop;
      }
      /** @type {Map<HTMLElement, DOMRect>} */
      const views = new Map();
      for (const band of bands) {
        const scroller = /** @type {HTMLElement} */ (band.host.closest('.scribe-library-rlist') ?? body);
        let view = views.get(scroller);
        if (!view) views.set(scroller, view = scroller.getBoundingClientRect());
        band.top = band.host.getBoundingClientRect().top - view.top;
      }
      let listDrawn = false;
      for (const band of bands) {
        const { host, items } = band;
        let first = 0;
        let last = Math.min(items.length, BAND_UNMEASURED_ITEMS) - 1;
        let pad = 0;
        if (band.cols) {
          const view = /** @type {DOMRect} */ (views.get(/** @type {HTMLElement} */ (host.closest('.scribe-library-rlist') ?? body)));
          const from = -band.top - BAND_OVERSCAN_PX;
          const to = -band.top + view.height + BAND_OVERSCAN_PX;
          if (band.tops) {
            const { tops } = band;
            let lo = 0;
            let hi = items.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if (tops[mid + 1] <= from) lo = mid + 1;
              else hi = mid;
            }
            first = lo;
            hi = items.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if (tops[mid] < to) lo = mid + 1;
              else hi = mid;
            }
            last = lo - 1;
            pad = first < items.length ? tops[first] : 0;
          } else {
            const rows = Math.ceil(items.length / band.cols);
            const firstRow = Math.max(0, Math.floor(from / band.pitch));
            const lastRow = Math.min(rows - 1, Math.floor(to / band.pitch));
            first = firstRow * band.cols;
            last = Math.min(items.length, (lastRow + 1) * band.cols) - 1;
            pad = firstRow * band.pitch;
          }
        }
        if (last < first) {
          first = 0;
          last = -1;
          pad = 0;
        }
        // Update paddingTop before the early return because a resize can change row pitch without changing first and last.
        host.style.paddingTop = pad ? `${pad}px` : '';
        if (!refresh && !sampled.has(band) && first === band.first && last === band.last && host.childElementCount) continue;
        band.first = first;
        band.last = last;
        if (band.tops) listDrawn = true;
        const focused = /** @type {?HTMLElement} */ (document.activeElement?.closest('[data-key]') ?? null);
        const focusedHere = focused?.parentElement === host;
        syncKeyedChildren(host, items.slice(first, last + 1), band.keyOf, band.build, refresh ? band.update : null);
        if (focused && focusedHere && !focused.isConnected) {
          heldFocus = { host, key: focused.dataset.key ?? '' };
          focusHold.focus({ preventScroll: true });
        }
      }
      if (heldFocus) {
        const { host, key } = heldFocus;
        const back = document.activeElement === focusHold && host.isConnected
          ? /** @type {?HTMLElement} */ ([...host.children].find((el) => /** @type {HTMLElement} */ (el).dataset.key === key) ?? null) : null;
        if (back) back.focus({ preventScroll: true });
        if (back || document.activeElement !== focusHold || !host.isConnected) heldFocus = null;
      }
      if (listDrawn) listRowsDrawn?.();
    } finally {
      tallying = false;
      dirStatsAll = null;
    }
    fitLiveLines(body.querySelectorAll('.live'));
    pinMoved();
    if (menuTargetElem && !menuTargetElem.isConnected) closeCardMenu();
  };

  let bandPlaceRaf = 0;
  /** Place the bands at the next frame, for a scroll or a change of width. */
  const placeBandsSoon = () => {
    if (bandPlaceRaf) return;
    bandPlaceRaf = requestAnimationFrame(() => {
      bandPlaceRaf = 0;
      if (!destroyed) placeBands();
    });
  };
  body.addEventListener('scroll', placeBandsSoon, { passive: true });
  let bandWidth = 0;
  const bandObserver = new ResizeObserver(([entry]) => {
    // CSS grid column counts follow the fractional width, so a sub-pixel resize can change columns while clientWidth stays unchanged.
    const width = entry.contentRect.width;
    if (width === bandWidth) {
      placeBandsSoon();
      return;
    }
    bandWidth = width;
    if (!width) {
      for (const band of bands) band.cols = 0;
      placeBandsSoon();
      return;
    }
    // Pin any pending scroll using the pre-resize row geometry before resetting band.cols and re-measuring.
    pinMoved();
    cancelAnimationFrame(bandPlaceRaf);
    bandPlaceRaf = 0;
    for (const band of bands) band.cols = 0;
    // Place synchronously inside ResizeObserver so the first paint at the new width already shows the re-anchored rows.
    if (!destroyed) placeBands();
  });
  bandObserver.observe(body);

  // Events of the cards and rows

  const ITEM_SELECTOR = '.scribe-library-card[data-rel-path], .scribe-library-row[data-rel-path]';

  body.addEventListener('pointerdown', (e) => {
    const item = e.target instanceof Element ? /** @type {?HTMLElement} */ (e.target.closest(ITEM_SELECTOR)) : null;
    if (!item || item.classList.contains('other') || item.dataset.fixed !== undefined) return;
    drag.beginCardDrag(e, item.dataset.relPath ?? '', item);
  });

  body.addEventListener('click', (e) => {
    const item = e.target instanceof Element ? /** @type {?HTMLElement} */ (e.target.closest(ITEM_SELECTOR)) : null;
    if (!item || drag.clickSuppressed()) return;
    const relPath = item.dataset.relPath ?? '';
    const dirPath = item.dataset.dirTarget;
    const other = item.classList.contains('other');
    // Resolved at click time: a reused element outlives the entry object it was built with.
    const entryNow = dirPath === undefined && !other ? manifest?.docs[relPath] : null;
    if (viewer._coarsePointer && !other) {
      if (dirPath !== undefined) openDir(dirPath);
      else if (entryNow) openEntryHere(relPath, entryNow);
      return;
    }
    // Recent and the just-added shelf repeat documents from the main grid, so Shift-selection keeps each in its own range.
    const band = bands.find((b) => b.host === item.parentElement);
    /** @param {ItemBand<unknown>} b */
    const joined = (b) => b.host.classList.contains('folders') || b.host.classList.contains('main');
    const run = band && joined(band) ? bands.filter(joined) : bands.filter((b) => b === band);
    applyClickSelection(e, relPath, run.flatMap((b) => b.items.map(b.pathOf)).filter(Boolean));
    if (entryNow && form === 'column' && !e.shiftKey && !e.ctrlKey && !e.metaKey) previewEntry(relPath, entryNow, e.altKey ? { group: sideGroup() } : {});
  });

  body.addEventListener('dblclick', (e) => {
    const item = e.target instanceof Element ? /** @type {?HTMLElement} */ (e.target.closest(ITEM_SELECTOR)) : null;
    if (!item || item.classList.contains('other') || e.shiftKey || e.ctrlKey || e.metaKey || drag.clickSuppressed()) return;
    const relPath = item.dataset.relPath ?? '';
    if (item.dataset.dirTarget !== undefined) {
      openDir(item.dataset.dirTarget);
      return;
    }
    const entryNow = manifest?.docs[relPath];
    if (!entryNow) return;
    if (e.altKey) openEntrySide(relPath, entryNow);
    else openEntryHere(relPath, entryNow);
  });

  // Leave a document card's diagnostic tooltip intact while still updating overflow tooltips that match meta.textContent.
  body.addEventListener('pointerover', (e) => {
    const meta = e.target instanceof Element ? /** @type {?HTMLElement} */ (e.target.closest('.scribe-library-card > .body > .meta')) : null;
    const first = /** @type {?HTMLElement} */ (meta?.firstElementChild ?? null);
    if (!meta || !first?.classList.contains('fact') || (meta.title && meta.title !== meta.textContent)) return;
    const bottom = meta.getBoundingClientRect().bottom - 0.5;
    const hidden = first.scrollWidth > first.clientWidth || [...meta.children].some((fact) => fact.getBoundingClientRect().top >= bottom);
    if (hidden) meta.title = meta.textContent;
    else meta.removeAttribute('title');
  });

  body.addEventListener('keydown', (e) => {
    const item = e.target instanceof Element ? /** @type {?HTMLElement} */ (e.target.closest(ITEM_SELECTOR)) : null;
    if (!item || item.classList.contains('other')) return;
    const relPath = item.dataset.relPath ?? '';
    const dirPath = item.dataset.dirTarget;
    if (dirPath !== undefined) {
      if (e.key === 'Enter' && !drag.clickSuppressed()) openDir(dirPath);
      else if (e.key === 'F2') {
        e.preventDefault();
        startFolderRename(dirPath, item);
      }
      return;
    }
    if (e.key !== 'Enter') return;
    const entryNow = manifest?.docs[relPath];
    if (!entryNow) return;
    if (e.altKey) openEntrySide(relPath, entryNow);
    else if (!drag.clickSuppressed()) openEntryHere(relPath, entryNow);
  });

  body.addEventListener('contextmenu', (e) => {
    const item = e.target instanceof Element ? /** @type {?HTMLElement} */ (e.target.closest(ITEM_SELECTOR)) : null;
    if (!item) return;
    e.preventDefault();
    // The touch hold-to-lift gesture opens this menu itself on a release in place.
    // Swallow the native long-press contextmenu Android fires in parallel so it does not open twice.
    if (drag.active() || (item.dataset.dirTarget === undefined && drag.touchDragRecent())) return;
    openCardMenu(e.clientX, e.clientY, item.dataset.relPath ?? '', item);
  });

  // --- Card context menu --------------------------------------------------

  // Reuses the Pages-view thumb-menu classes so the two grids' menus look identical.
  const menuElem = document.createElement('div');
  menuElem.className = 'scribe-thumb-menu';
  menuElem.style.display = 'none';
  surface.appendChild(menuElem);
  /** @type {?HTMLElement} */
  let menuTargetElem = null;

  const closeCardMenu = () => {
    menuElem.style.display = 'none';
    if (menuTargetElem) {
      menuTargetElem.classList.remove('context');
      menuTargetElem = null;
    }
    document.removeEventListener('pointerdown', onMenuOutside);
    document.removeEventListener('keydown', onMenuKey, true);
  };
  /** @param {PointerEvent} e */
  const onMenuOutside = (e) => {
    if (!menuElem.contains(/** @type {Node} */(e.target))) closeCardMenu();
  };
  /** @param {KeyboardEvent} e */
  const onMenuKey = (e) => {
    if (e.key !== 'Escape') return;
    // preventDefault marks the Escape used, so the viewer's mode-exit handler does not also fire.
    // The listener runs in the capture phase, because the viewer's handler was registered first and would act before this mark.
    e.preventDefault();
    closeCardMenu();
  };

  /**
   * Save each listed file as it is stored (a document's source PDF, or a non-PDF file as it is), one download apiece.
   * @param {string[]} relPaths
   */
  const saveCopies = async (relPaths) => {
    if (!store) return;
    for (const p of relPaths) {
      try {
        await saveAs(await store.readFile(p), titleOf(p));
      } catch (err) {
        viewer._showToast(`Couldn't save “${titleOf(p)}” — ${err instanceof Error ? err.message : 'the file could not be read'}.`);
      }
    }
  };

  const colsMenu = document.createElement('div');
  colsMenu.className = 'scribe-library-menu scribe-library-cols-menu';
  colsMenu.setAttribute('role', 'menu');
  colsMenu.setAttribute('aria-label', 'Columns');
  colsMenu.style.display = 'none';
  surface.appendChild(colsMenu);
  /** @type {?{x: number, y: number}} The point the column menu opens at. */
  let colsMenuPoint = null;
  /** Move focus to a visible header control if no visible one is focused. */
  const focusHeader = () => {
    const head = body.querySelector('.scribe-library-lhead');
    const active = document.activeElement;
    if (!head || (active instanceof HTMLElement && head.contains(active) && active.offsetParent !== null)) return;
    const next = [...head.querySelectorAll('[tabindex="0"]')].find((el) => el instanceof HTMLElement && el.offsetParent !== null);
    if (next instanceof HTMLElement) next.focus();
  };
  const colsDropdown = createDropdown({
    show: () => {
      if (viewMode === 'grid') return null;
      const view = viewMode;
      const labels = ['Name', 'Pages', 'Size', 'Added', 'Last opened'];
      if (view === 'compact') labels.push('Status');
      const host = body.querySelector('.scribe-library-rlist');
      const entry = colChosen[colKey()];
      colsMenu.replaceChildren();
      /**
       * Add one row to the column menu.
       * @param {string} label
       * @param {{on?: boolean, role: string, disabled?: boolean, note?: string}} how
       * @param {() => void} act
       */
      const row = (label, how, act) => {
        const it = document.createElement('div');
        it.className = `scribe-library-menu-item${how.on ? ' on' : ''}`;
        it.setAttribute('role', how.role);
        if (how.role === 'menuitemcheckbox') it.setAttribute('aria-checked', String(!!how.on));
        it.innerHTML = MENU_CHECK_SVG;
        it.appendChild(document.createTextNode(label));
        if (how.note) {
          const note = document.createElement('span');
          note.className = 'note';
          note.textContent = how.note;
          it.appendChild(note);
        }
        if (how.disabled) {
          it.classList.add('disabled');
          it.setAttribute('aria-disabled', 'true');
        } else {
          it.addEventListener('click', () => {
            const byKeys = colsMenu.contains(document.activeElement);
            colsDropdown.close();
            act();
            saveCols();
            listColsRefit?.();
            if (byKeys) focusHeader();
          });
        }
        colsMenu.appendChild(it);
      };
      row(labels[0], { on: true, role: 'menuitemcheckbox', disabled: true }, () => {});
      for (let j = 1; j < labels.length; j++) {
        const on = !colUserHidden[view].has(j);
        const note = on && host?.classList.contains(`scribe-library-cols-drop-${j}`) ? 'no room' : undefined;
        row(labels[j], { on, role: 'menuitemcheckbox', note }, () => {
          if (on) colUserHidden[view].add(j);
          else colUserHidden[view].delete(j);
        });
      }
      const sep = document.createElement('div');
      sep.className = 'scribe-library-menu-sep';
      colsMenu.appendChild(sep);
      row('Reset column widths', { role: 'menuitem', disabled: !Object.keys(entry).length }, () => {
        for (const k of Object.keys(entry)) delete entry[k];
      });
      colsMenu.style.display = '';
      const bounds = surface.getBoundingClientRect();
      const point = colsMenuPoint ?? { x: bounds.left + 4, y: bounds.top + 4 };
      colsMenu.style.left = `${Math.max(4, Math.min(point.x - bounds.left, bounds.width - colsMenu.offsetWidth - 4))}px`;
      colsMenu.style.top = `${Math.max(4, Math.min(point.y - bounds.top, bounds.height - colsMenu.offsetHeight - 4))}px`;
      return colsMenu;
    },
    hide: () => {
      colsMenu.style.display = 'none';
    },
    rows: '.scribe-library-menu-item',
  });

  /**
   * Show a file of the root folder in the system's file manager.
   * @param {string} relPath
   */
  const showInFileManager = async (relPath) => {
    const from = store;
    if (!from) return;
    try {
      await from.readFile(relPath);
    } catch {
      const entry = store === from ? manifest?.docs[relPath] : null;
      if (entry) {
        entry.status = 'missing';
        if (ingest) ingest.missing = null;
        saveManifestSoon();
        render();
      }
      viewer._showToast(`Couldn't show “${titleOf(relPath)}” — the file is no longer at ${relPath}.`);
      return;
    }
    shell.revealFile(from.id, relPath);
  };

  /**
   * Open the context menu at the cursor for the doc at `relPath`, or for a folder when the key carries a trailing slash.
   * When a doc card is part of a 2+ selection, the actions apply to every selected document.
   * @param {number} clientX
   * @param {number} clientY
   * @param {string} relPath
   * @param {HTMLElement} card
   * @param {(group: number) => void} [openHit] - Given for a search result, it opens the result's page as a tab that stays, in that editor group.
   *   The menu then offers only Open, Copy name, Show in Folder and the file manager item.
   */
  const openCardMenu = (clientX, clientY, relPath, card, openHit) => {
    if (!store || !manifest) return;
    const canReveal = isLibrary && !!shell?.revealFile && folderDirs.has(store.id);
    closeCardMenu();
    card.classList.add('context');
    menuTargetElem = card;
    menuElem.replaceChildren();
    /** @param {string} label @param {boolean} danger @param {() => void} fn */
    const addItem = (label, danger, fn) => {
      const item = document.createElement('div');
      item.className = danger ? 'scribe-thumb-menu-item danger' : 'scribe-thumb-menu-item';
      item.textContent = label;
      item.addEventListener('click', () => {
        if (item.classList.contains('disabled')) return;
        closeCardMenu();
        fn();
      });
      menuElem.appendChild(item);
      return item;
    };
    /**
     * Add the Index item for the documents among `docPaths` that changed on disk, failed, or are queued while bulk indexing is paused.
     * @param {string[]} docPaths
     */
    const addIndexItem = (docPaths) => {
      const paused = !!ingest?.bulkPaused;
      const stale = docPaths.filter((p) => {
        const status = manifest?.docs[p]?.status;
        return status === 'changed' || status === 'error' || (paused && status === 'pending');
      });
      if (!stale.length) return;
      addItem('Index', false, async () => {
        if (!ingest) return;
        for (const p of stale) {
          const hash = manifest?.docs[p]?.hash;
          if (hash) sessions.invalidate(hash);
          await ingest.enqueue(p);
        }
        render();
        ingest.start();
      });
    };
    /**
     * Add the Recognize text item for the documents among `docPaths` with pages to recognize.
     * @param {string[]} docPaths
     * @param {boolean} single - Whether the menu is for one document, whose item carries no counts.
     */
    const addRecognizeItem = (docPaths, single) => {
      const eligible = docPaths.filter(recognizable);
      if (!eligible.length) return;
      const pages = eligible.reduce((n, p) => n + (manifest?.docs[p]?.pagesToRecognize ?? 0), 0);
      const label = single ? 'Recognize text'
        : `Recognize text (${countFormat.format(eligible.length)} document${eligible.length === 1 ? '' : 's'}, ${countFormat.format(pages)} page${pages === 1 ? '' : 's'})`;
      addItem(label, false, () => queueRecognize(eligible, { urgent: single }));
    };
    /**
     * Add the Cancel text recognition item for the documents among `docPaths` queued for recognition or being recognized.
     * @param {string[]} docPaths
     */
    const addCancelRecognizeItem = (docPaths) => {
      const queued = docPaths.filter((p) => !!manifest?.docs[p]?.ocrQueued);
      if (!queued.length) return;
      const label = docPaths.length === 1 ? 'Cancel text recognition'
        : queued.length === docPaths.length ? `Cancel text recognition (${queued.length} document${queued.length === 1 ? '' : 's'})`
          : `Cancel text recognition (${queued.length} of ${docPaths.length})`;
      addItem(label, false, () => cancelRecognition(queued));
    };
    /**
     * Add the item that shows the file at `path` in the system's file manager.
     * @param {string} path
     */
    const addFileManagerItem = (path) => {
      if (!canReveal) return;
      const item = addItem(revealLabel, false, () => showInFileManager(path));
      if (manifest?.docs[path]?.status === 'missing') item.classList.add('disabled');
    };
    const split = !!viewer._rightGroup && !viewer._phoneUi;
    const sideName = (/** @type {number} */ g) => (g === 1 ? 'Right' : 'Left');
    if (openHit) {
      addItem(split ? `Open on the ${sideName(targetGroup())}` : 'Open', false, () => openHit(targetGroup()));
      if (split) addItem(`Open on the ${sideName(sideGroup())}`, false, () => openHit(sideGroup()));
      addItem('Copy name', false, () => navigator.clipboard?.writeText(titleOf(relPath)).catch(() => { }));
      if (isLibrary) addItem('Show in Folder', false, () => showInLibrary([relPath]));
      addFileManagerItem(relPath);
    } else if (relPath.endsWith('/')) {
      addItem('Open', false, () => openDir(relPath.slice(0, -1)));
      if (!readOnly) addItem('Rename', false, () => startFolderRename(relPath.slice(0, -1), card));
      if (!readOnly) addItem('Move to…', false, () => openMovePicker(moveSetFor(relPath), card));
      const docsUnder = Object.keys(manifest.docs).filter((p) => p.startsWith(relPath));
      addIndexItem(docsUnder);
      addRecognizeItem(docsUnder, false);
      addCancelRecognizeItem(docsUnder);
      if (canReveal) addItem(revealLabel, false, () => { if (store) shell.revealFile(store.id, relPath.slice(0, -1)); });
    } else {
      const multi = selectedPaths.has(relPath) && selectedPaths.size >= 2;
      // Folder keys in a mixed selection drop out here, because these actions are document and file verbs.
      const chosen = multi ? [...selectedPaths] : [relPath];
      const paths = chosen.filter((p) => manifest && manifest.docs[p]);
      const otherPaths = chosen.filter((p) => (manifest?.others ?? []).includes(p));
      const all = [...paths, ...otherPaths];
      if (all.length >= 2) {
        const menuHeader = document.createElement('div');
        menuHeader.className = 'scribe-thumb-menu-header';
        menuHeader.textContent = otherPaths.length ? `${all.length} files` : `${paths.length} documents`;
        menuElem.appendChild(menuHeader);
      }
      const openItem = addItem(split ? `Open on the ${sideName(targetGroup())}` : 'Open', false, async () => {
        for (const p of paths) {
          const entry = manifest && manifest.docs[p];
          if (entry) await openEntryHere(p, entry);
        }
      });
      // Files Scribe cannot open keep the verb in place, greyed, so the menu reads the same on every row.
      if (!paths.length) openItem.classList.add('disabled');
      if (paths.length === 1 && split) {
        addItem(`Open on the ${sideName(sideGroup())}`, false, () => {
          const entry = manifest && manifest.docs[paths[0]];
          if (entry) openEntrySide(paths[0], entry);
        });
      }
      const saveEllipsis = shell || 'acquireVsCodeApi' in window || scribeLib.opt.saveAs ? '…' : '';
      addItem(all.length === 1 ? `Save a copy${saveEllipsis}` : `Save copies${saveEllipsis}`, false, () => saveCopies(all));
      addItem(all.length === 1 ? 'Copy name' : 'Copy names', false, () => navigator.clipboard?.writeText(all.map(titleOf).join('\n')).catch(() => { }));
      if (!readOnly && paths.length) addItem('Move to…', false, () => openMovePicker(moveSetFor(relPath), card));
      addIndexItem(paths);
      addRecognizeItem(paths, paths.length === 1);
      addCancelRecognizeItem(paths);
      if (all.length === 1) addFileManagerItem(all[0]);
      const single = paths.length === 1 && !otherPaths.length ? manifest.docs[paths[0]] : null;
      const revertPath = single && single.status === 'indexed' && single.hash && (single.editedAt || single.recognizedAt) ? paths[0] : null;
      const canRemove = isLibrary && paths.length > 0 && !otherPaths.length;
      if (revertPath || canRemove) menuElem.appendChild(document.createElement('hr')).className = 'scribe-thumb-menu-divider';
      if (revertPath) addItem('Revert to original', true, () => openRevertDialog(revertPath));
      if (canRemove) {
        addItem('Delete notes and edits', true, async () => {
          if (!store || !manifest) return;
          const msg = paths.length === 1
            ? `Delete the notes and edits saved for “${titleOf(paths[0])}”?\n\nThe document file itself is not touched.`
            : `Delete the notes and edits saved for ${paths.length} documents?\n\nThe document files themselves are not touched.`;
          if (!window.confirm(msg)) return;
          await forgetDocs(paths);
          render();
        });
      }
    }

    // Show first so the menu has measurable dimensions, then clamp it inside the surface.
    menuElem.style.display = '';
    const hostRect = surface.getBoundingClientRect();
    const left = Math.min(clientX - hostRect.left, hostRect.width - menuElem.offsetWidth - 4);
    const top = Math.min(clientY - hostRect.top, hostRect.height - menuElem.offsetHeight - 4);
    menuElem.style.left = `${Math.max(4, left)}px`;
    menuElem.style.top = `${Math.max(4, top)}px`;
    // Deferred so the pointerdown that opened the menu does not immediately close it.
    setTimeout(() => document.addEventListener('pointerdown', onMenuOutside), 0);
    document.addEventListener('keydown', onMenuKey, true);
  };

  /**
   * Format an open failure as a short reason for a toast message.
   * Strips any trailing period so callers can append punctuation.
   * @param {unknown} err
   * @returns {string}
   */
  const failureCause = (err) => {
    if (!(err instanceof Error)) return 'the file could not be loaded';
    return err.name === 'PdfPasswordError' ? 'it needs a password' : err.message.replace(/\.$/, '');
  };

  /**
   * Return the file and indexing status badge for a document's card or row.
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   * @returns {?{html: string, title?: string}}
   */
  const badgeFor = (entry) => {
    if (entry.status === 'missing') return { html: '<span class="scribe-library-badge error">Missing</span>' };
    if (entry.status === 'changed') return { html: '<span class="scribe-library-badge warn">Changed</span>' };
    if (entry.status === 'error') return { html: '<span class="scribe-library-badge error">Failed</span>', title: entry.error };
    if (entry.status === 'pending') return { html: '<span class="scribe-library-badge">Queued</span>' };
    return null;
  };

  /**
   * Display state for a document or folder searchability ring.
   * `frac` is the fraction currently shown on an active arc, following the run's progress with a short lag.
   * @typedef {{state: keyof typeof TEXT_RING_SVG, frac: number, tip: string, act: string}} TextRing
   */
  /**
   * Aggregated searchability ring state for all documents under a folder at any depth.
   * `queued` and `failed` count documents, while `left`, `queuedPages`, `noText`, and `lowQuality` count pages.
   * `noText` counts pages in documents with missing or incomplete text (all pages scheduled for recognition under a trusted layer).
   * `lowQuality` counts pages in documents with incomplete or untrusted searchable text.
   * @typedef {{active: boolean, left: number, queued: number, queuedPages: number, failed: number, noText: number, lowQuality: number, done: boolean}} TextTally
   */

  /**
   * Pages a queued or running recognition task is expected to send to the engine.
   * Falls back to `pageCount` when `pagesToRecognize` is 0, such as for a "Recognize again" run or a document awaiting indexing.
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const plannedPages = (entry) => entry.pagesToRecognize || entry.pageCount || 0;
  /** Return the number of recognition engine workers available to process pages concurrently. */
  const fillWorkers = () => gs.schedulerInner?.getNumWorkers() || 1;
  /** Whether the recognition batch goes on to another document once the current one ends. */
  const batchContinues = () => !!ingest && ingest.recognizeLane.length > 0 && ingest.pickRecognize() >= 0;
  /** Fraction of the remaining distance a smoothed progress value closes over `dt` ms. */
  const followShare = (dt) => 1 - Math.exp(-Math.min(100, dt) / 180);
  /**
   * Estimate the active recognition run's completion fraction at `now`.
   * @param {number} now
   */
  const fillTarget = (now) => {
    if (!activeRun) return 0;
    let pages = activeRun.done;
    for (const slot of activeRun.slots) pages += 1 - Math.exp(-(now - slot.start) / (0.6 * slot.pace));
    const frac = activeRun.total ? Math.min(1, pages / activeRun.total) : 0;
    if (activeRun.mode !== 'quality') return frac;
    return 0.9 * frac + (activeRun.tailStart === null ? 0 : 0.1 * (1 - Math.exp(-(now - activeRun.tailStart) / fillPace.quality.steady)));
  };
  /**
   * Advance the batch fraction a folder's ring shows and return it with the pages finished under the folder in this batch.
   * @param {string} dirPath
   * @param {number} queuedPages - Pages of the documents queued under the folder.
   */
  const folderFill = (dirPath, queuedPages) => {
    const now = performance.now();
    let rec = queueRun.folders.get(dirPath);
    if (!rec) queueRun.folders.set(dirPath, rec = { shown: 0, queued: queuedPages, frameAt: now });
    rec.queued = queuedPages;
    const prefix = `${dirPath}/`;
    let done = 0;
    for (const [p, n] of queueRun.donePages) if (p.startsWith(prefix)) done += n;
    const run = activeRun && activeRun.path.startsWith(prefix) ? activeRun : null;
    const total = done + (run ? run.total : 0) + rec.queued;
    const target = total ? (done + (run ? run.shown * run.total : 0)) / total : 0;
    rec.shown = Math.max(rec.shown, rec.shown + (target - rec.shown) * followShare(now - rec.frameAt));
    rec.frameAt = now;
    return { done, shown: rec.shown };
  };
  /** The batch's completion fraction across the whole recognition lane, by pages finished, running and queued. */
  const lanePageFill = () => {
    let done = 0;
    for (const n of queueRun.donePages.values()) done += n;
    let queued = 0;
    if (ingest && manifest) for (const r of ingest.recognizeLane) queued += manifest.docs[r.relPath] ? plannedPages(manifest.docs[r.relPath]) : 0;
    const total = done + (activeRun ? activeRun.total : 0) + queued;
    return total ? (done + (activeRun ? activeRun.shown * activeRun.total : 0)) / total : 0;
  };
  let fillRaf = 0;
  /** Advance and draw one animation frame for active document rings, folder rings, and the path bar strip. */
  const fillFrame = () => {
    fillRaf = 0;
    const now = performance.now();
    if (activeRun) {
      const dt = Math.min(100, now - activeRun.frameAt);
      const was = activeRun.shown;
      activeRun.shown = Math.max(activeRun.shown, activeRun.shown + (fillTarget(now) - activeRun.shown) * followShare(dt));
      activeRun.velocity = dt > 0 ? (80 * (activeRun.shown - was)) / dt : 0;
      activeRun.frameAt = now;
    }
    let active = !!activeRun;
    for (const arc of body.querySelectorAll('.scribe-library-ring.active:not(.closing) .arc')) {
      const dir = /** @type {?HTMLElement} */ (arc.closest('[data-dir-target]'))?.dataset.dirTarget;
      let frac;
      if (dir !== undefined) {
        const rec = queueRun.folders.get(dir);
        if (!rec) continue;
        frac = folderFill(dir, rec.queued).shown;
      } else if (activeRun) frac = activeRun.shown;
      else continue;
      active = true;
      const len = 6 + 80 * frac;
      /** @type {SVGElement} */ (arc).style.strokeDasharray = `${len} ${100 - len}`;
    }
    if (pathBar.classList.contains('live') && ingest) {
      const target = lanePageFill();
      queueRun.jobShown = Math.max(queueRun.jobShown, queueRun.jobShown + (target - queueRun.jobShown) * followShare(now - queueRun.jobAt));
      queueRun.jobAt = now;
      jobElem.style.setProperty('--f', queueRun.jobShown.toFixed(4));
      jobHair.style.setProperty('--f', queueRun.jobShown.toFixed(4));
      active = true;
    }
    if (active) fillRaf = requestAnimationFrame(fillFrame);
  };
  /** Start the fill loop unless it is already running. */
  const fillWake = () => {
    if (!fillRaf) fillRaf = requestAnimationFrame(fillFrame);
  };

  /**
   * Return whether the document can be queued for text recognition.
   * @param {string} relPath
   */
  const recognizable = (relPath) => {
    const entry = manifest?.docs[relPath];
    return !!entry && entry.status === 'indexed' && !!entry.hash && !entry.ocrQueued && (entry.pagesToRecognize ?? 0) > 0;
  };

  /**
   * Count the pages to recognize across `paths`.
   * Pages from documents with missing or incomplete text (all pages scheduled under a trusted layer) are counted in `noText`.
   * Pages from documents with incomplete or untrusted searchable text are counted in `lowQuality`.
   * @param {string[]} paths - Document paths present in the manifest.
   */
  const countRecognizePages = (paths) => {
    let noText = 0;
    let lowQuality = 0;
    for (const p of paths) {
      const entry = /** @type {LibraryDocEntry} */ (manifest?.docs[p]);
      const n = entry.pagesToRecognize ?? 0;
      if (entry.layerTrusted === false || n < entry.pageCount) lowQuality += n;
      else noText += n;
    }
    return { noText, lowQuality };
  };

  /**
   * The ring a document shows, or null for a document that shows none.
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   * @returns {?TextRing}
   */
  const textRingOf = (relPath, entry) => {
    if (entry.status === 'missing' || entry.status === 'error' || entry.status === 'pending' || entry.portfolio) return null;
    const pages = entry.pagesToRecognize ?? 0;
    const pagesText = `${countFormat.format(pages)} page${pages === 1 ? '' : 's'}`;
    // Canceling clears ocrQueued immediately while the run stays set until the abort finishes.
    // A finished run stays active from its save until onDocDone draws its check, so its ring is never dropped in between.
    if (activeRun && relPath === activeRun.path && (entry.ocrQueued || (ingest?.recognized?.relPath === relPath && ingest.recognized.outcome === 'done'))) {
      return {
        state: 'active', frac: activeRun.shown, tip: `Recognizing ${activeRun.done} of ${countFormat.format(activeRun.total)} page${activeRun.total === 1 ? '' : 's'}`, act: 'Cancel',
      };
    }
    if (entry.ocrQueued) {
      const planned = plannedPages(entry);
      return {
        state: 'queued', frac: 0, tip: planned ? `Queued · ${countFormat.format(planned)} page${planned === 1 ? '' : 's'}` : 'Queued', act: 'Cancel',
      };
    }
    if (entry.ocrError) {
      return {
        state: 'failed', frac: 0, tip: 'Recognition didn’t finish', act: 'Retry',
      };
    }
    if (pages > 0) {
      const lowQuality = entry.layerTrusted === false || pages < entry.pageCount;
      return {
        state: 'unsearchable', frac: 0, tip: `${lowQuality ? 'Incomplete or low-quality text' : 'Missing or incomplete text'} · ${pagesText}`, act: 'Recognize',
      };
    }
    return doneHere.has(relPath) ? {
      state: 'done', frac: 0, tip: 'Searchable', act: '',
    } : null;
  };

  /**
   * Count one document's ring in the tally of a folder above it.
   * @param {TextTally} tally
   * @param {TextRing} ring
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const tallyTextRing = (tally, ring, entry) => {
    const pages = entry.pagesToRecognize ?? 0;
    if (ring.state === 'active') {
      tally.active = true;
      if (activeRun) tally.left += Math.max(0, activeRun.total - activeRun.done);
    } else if (ring.state === 'queued') {
      tally.queued += 1;
      tally.left += plannedPages(entry);
      tally.queuedPages += plannedPages(entry);
    } else if (ring.state === 'failed') tally.failed += 1;
    else if (ring.state === 'done') tally.done = true;
    else if (entry.layerTrusted === false || pages < entry.pageCount) tally.lowQuality += pages;
    else tally.noText += pages;
  };

  /**
   * Return the highest-priority searchability ring for a folder, or null if none applies.
   * @param {TextTally} tally
   * @param {string} dirPath
   * @returns {?TextRing}
   */
  const dirTextRing = (tally, dirPath) => {
    /** @param {number} n */
    const pagesText = (n) => `${countFormat.format(n)} page${n === 1 ? '' : 's'}`;
    // A folder with pages finished in this batch and more queued stays active between its documents, and while the batch runs in another folder.
    const batch = tally.active || tally.queued ? folderFill(dirPath, tally.queuedPages) : null;
    if (batch && (tally.active || (batch.done && batchContinues()))) {
      return {
        state: 'active', frac: batch.shown, tip: `Recognizing · ${pagesText(tally.left)} left`, act: 'Cancel',
      };
    }
    if (tally.queued) {
      return {
        state: 'queued', frac: 0, tip: `Queued · ${pagesText(tally.left)}`, act: 'Cancel',
      };
    }
    if (tally.failed) {
      return {
        state: 'failed', frac: 0, tip: `Recognition didn’t finish · ${countFormat.format(tally.failed)} document${tally.failed === 1 ? '' : 's'}`, act: 'Retry',
      };
    }
    if (tally.noText || tally.lowQuality) {
      const kind = tally.noText && tally.lowQuality ? 'Missing or low-quality text' : tally.noText ? 'Missing or incomplete text' : 'Incomplete or low-quality text';
      return {
        state: 'unsearchable', frac: 0, tip: `${kind} · ${pagesText(tally.noText + tally.lowQuality)}`, act: 'Recognize',
      };
    }
    return tally.done ? {
      state: 'done', frac: 0, tip: 'Searchable', act: '',
    } : null;
  };

  /**
   * Animate an active searchability ring in place into its completed check mark.
   * @param {HTMLElement} btn
   */
  const closeTextRing = (btn) => {
    const svg = /** @type {SVGElement} */ (btn.querySelector('svg'));
    const arc = /** @type {SVGElement} */ (btn.querySelector('.arc'));
    const dot = /** @type {SVGElement} */ (btn.querySelector('.dot'));
    let len = parseFloat(arc.style.strokeDasharray) || 6;
    let carried = Math.max(0, fillHandoff);
    let last = performance.now();
    let settledAt = 0;
    btn.dataset.state = 'done';
    btn.classList.add('closing');
    /** @type {?SVGElement} */
    let rim = null;
    /** @type {?SVGElement} */
    let check = null;
    const step = () => {
      if (!btn.isConnected || btn.dataset.state !== 'done' || !btn.classList.contains('closing')) return;
      const now = performance.now();
      const dt = Math.min(100, now - last);
      last = now;
      if (len < 100) {
        carried *= Math.exp(-dt / 120);
        len = Math.min(100, len + Math.max((100 - len) * followShare(dt), carried * dt, 0.06 * dt));
        arc.style.strokeDasharray = `${len} ${100 - len}`;
        dot.setAttribute('r', String(1.65 * (1 - Math.min(1, Math.max(0, (len - 88) / 12)))));
        const crest = Math.min(1, Math.max(0, (len - 92) / 8));
        svg.style.transform = `scale(${1 + 0.056 * crest * crest * (3 - 2 * crest)})`;
        requestAnimationFrame(step);
        return;
      }
      if (!rim || !check) {
        svg.innerHTML = `<circle class="bk" cx="8" cy="8" r="6"/>${TEXT_RING_SVG.done}`;
        rim = /** @type {SVGElement} */ (svg.querySelector('.rg'));
        check = /** @type {SVGElement} */ (svg.querySelector('.chk'));
        settledAt = now;
      }
      const v = Math.min(1, (now - settledAt) / 440);
      const settled = 1 - (1 - v) ** 3;
      const ink = `color-mix(in srgb, var(--scribe-accent) ${100 - 100 * settled}%, var(--ring-ok))`;
      rim.style.stroke = ink;
      rim.style.strokeWidth = String(1.85 - 0.35 * settled);
      check.style.stroke = ink;
      check.style.strokeDashoffset = String(10 * (1 - settled));
      svg.style.transform = `scale(${1.056 - 0.056 * settled})`;
      if (v < 1) {
        requestAnimationFrame(step);
        return;
      }
      btn.className = 'scribe-library-ring done';
      svg.style.transform = '';
      rim.removeAttribute('style');
      check.removeAttribute('style');
    };
    requestAnimationFrame(step);
  };

  /**
   * Draw `ring` on `host`, or remove the ring when `ring` is null.
   * @param {HTMLElement} host - Direct parent element for the ring.
   * @param {?TextRing} ring
   * @param {() => void} onPick
   */
  const syncTextRing = (host, ring, onPick) => {
    let btn = /** @type {?HTMLButtonElement} */ (host.querySelector(':scope > .scribe-library-ring'));
    if (!ring) {
      btn?.remove();
      return;
    }
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      for (const type of ['pointerdown', 'click', 'dblclick']) btn.addEventListener(type, (e) => e.stopPropagation());
      host.appendChild(btn);
    }
    btn.onclick = onPick;
    btn.dataset.tip = ring.tip;
    if (ring.act) btn.dataset.tipKey = ring.act;
    else delete btn.dataset.tipKey;
    btn.setAttribute('aria-label', ring.act ? `${ring.tip} · ${ring.act}` : ring.tip);
    const before = btn.dataset.state;
    if (before !== ring.state) {
      if (before === 'active' && ring.state === 'done' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        closeTextRing(btn);
        return;
      }
      btn.dataset.state = ring.state;
      btn.className = `scribe-library-ring ${ring.state}`;
      btn.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><circle class="bk" cx="8" cy="8" r="6"/>${TEXT_RING_SVG[ring.state]}</svg>`;
    }
    // The arc is drawn here as well as by the fill loop, so a ring mounted mid-run is right on its first frame.
    if (ring.state === 'active' && !btn.classList.contains('closing')) {
      const len = 6 + 80 * ring.frac;
      /** @type {SVGElement} */ (btn.querySelector('.arc')).style.strokeDasharray = `${len} ${100 - len}`;
      fillWake();
    }
  };

  /**
   * Queue or cancel recognition for a document when its ring is clicked.
   * @param {string} relPath
   */
  const pickDocRing = (relPath) => {
    if (manifest?.docs[relPath]?.ocrQueued) cancelRecognition([relPath]);
    else if (recognizable(relPath)) queueRecognize([relPath], { urgent: true });
  };

  /**
   * Act on a click on a folder's ring, for every document under the folder at any depth.
   * @param {string} dirPath
   */
  const pickDirRing = (dirPath) => {
    if (!manifest) return;
    const under = Object.keys(manifest.docs).filter((p) => p.startsWith(`${dirPath}/`));
    const queued = under.filter((p) => manifest?.docs[p]?.ocrQueued);
    if (queued.length) cancelRecognition(queued);
    else queueRecognize(under.filter(recognizable));
  };

  /**
   * Draw a document's ring on its card or row.
   * @param {HTMLElement} el
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const syncDocRing = (el, relPath, entry) => {
    const host = el.classList.contains('scribe-library-card') ? el : /** @type {?HTMLElement} */ (el.querySelector(':scope > .nm > .th') ?? el.querySelector(':scope > .nm'));
    if (host) syncTextRing(host, textRingOf(relPath, entry), () => pickDocRing(relPath));
  };

  /**
   * Draw a folder's ring on its card or row.
   * @param {HTMLElement} el
   * @param {string} dirPath
   * @param {TextTally} tally
   */
  const syncDirRing = (el, dirPath, tally) => {
    const fold = el.querySelector(el.classList.contains('scribe-library-card') ? '.scribe-library-fold > .front' : '.scribe-library-fold');
    const host = /** @type {?HTMLElement} */ (fold ?? el.querySelector(':scope > .nm'));
    if (host) syncTextRing(host, dirTextRing(tally, dirPath), () => pickDirRing(dirPath));
  };

  /**
   * Fill a card's meta line (or a row's status slot) with the transient post-revert line.
   * @param {HTMLElement} host
   */
  const fillRevertFeedback = (host) => {
    if (!revertFeedback) return;
    if (revertFeedback.phase === 'restored') {
      host.appendChild(document.createTextNode('Edits restored.'));
      return;
    }
    host.appendChild(document.createTextNode('Reverted'));
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'undo';
    undo.textContent = 'Undo';
    undo.addEventListener('pointerdown', (e) => e.stopPropagation());
    undo.addEventListener('click', (e) => {
      e.stopPropagation();
      undoRevert();
    });
    host.appendChild(undo);
  };

  /**
   * The child elements a card's or row's updates write to, kept from its build.
   * `slot`, `glyph` and `note` are the parts an update adds and takes away: a card's status slot, a row's portfolio glyph and a row's second line.
   * @type {WeakMap<HTMLElement, {img?: HTMLImageElement, body?: HTMLElement, meta?: HTMLElement, strip?: HTMLElement, nm?: HTMLElement, stack?: HTMLElement,
   *   slot?: ?HTMLElement, glyph?: ?HTMLElement, note?: ?HTMLElement}>}
   */
  const itemParts = new WeakMap();

  /**
   * Append `facts` to a card's summary line as separate `.fact` spans.
   * @param {HTMLElement} host
   * @param {(string | [text: string, cls: string])[]} facts
   */
  const appendFacts = (host, facts) => {
    facts.forEach((fact, i) => {
      const el = document.createElement('span');
      el.className = 'fact';
      if (i) {
        const sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = ' · ';
        el.appendChild(sep);
      }
      if (typeof fact === 'string') {
        el.appendChild(document.createTextNode(fact));
      } else {
        const inner = document.createElement('span');
        inner.className = fact[1];
        inner.textContent = fact[0];
        el.appendChild(inner);
      }
      host.appendChild(el);
    });
  };

  /**
   * Refresh everything a doc card shows from `entry`, leaving the shell and its listeners in place.
   * @param {HTMLElement} card
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const updateCard = (card, relPath, entry) => {
    const parts = /** @type {{img: HTMLImageElement, body: HTMLElement, meta: HTMLElement, slot?: ?HTMLElement}} */ (itemParts.get(card));
    card.classList.toggle('selected', selectedPaths.has(relPath));
    card.classList.toggle('showing', showingPaths.has(relPath));
    // A portfolio's cover sheet is never shown, so its card carries the portfolio glyph where the thumbnail would be.
    if (!!entry.portfolio !== card.classList.contains('portfolio')) {
      card.classList.toggle('portfolio', !!entry.portfolio);
      card.querySelector(':scope > .fthumb')?.remove();
      if (entry.portfolio) {
        const icon = document.createElement('div');
        icon.className = 'fthumb';
        icon.innerHTML = `<span class="fi">${PORTFOLIO_SVG}</span>`;
        card.insertBefore(icon, card.firstChild);
      }
    }
    if (!entry.portfolio) setThumbSrc(parts.img, entry);
    const { meta } = parts;
    meta.textContent = '';
    meta.removeAttribute('title');
    const feedback = !!revertFeedback && revertFeedback.relPath === relPath;
    if (feedback) {
      meta.classList.add('fb');
      fillRevertFeedback(meta);
    } else {
      meta.classList.remove('fb');
      /** @type {(string | [string, string])[]} */
      const facts = [];
      if (entry.pageCount) facts.push(`${countFormat.format(entry.pageCount)} page${entry.pageCount === 1 ? '' : 's'}`);
      if (entry.size) facts.push(fmtBytes(entry.size));
      if (entry.ocrFileError) {
        facts.push(['Text data not used', 'err']);
        meta.title = entry.ocrFileError;
      } else if (entry.ocrFile) {
        facts.push(entry.ocrFileNote ? 'Text data auto-aligned' : 'Text data attached');
        meta.title = entry.ocrFileNote || entry.ocrFile;
      }
      appendFacts(meta, facts);
    }
    syncDocRing(card, relPath, entry);
    const badge = badgeFor(entry);
    let slot = parts.slot?.parentElement === card ? parts.slot : null;
    if (badge) {
      if (slot?.classList.contains('gone')) { slot.remove(); slot = null; }
      let fresh = false;
      if (!slot) {
        fresh = true;
        slot = document.createElement('div');
        slot.className = 'status';
        card.insertBefore(slot, parts.body);
        parts.slot = slot;
      }
      slot.innerHTML = badge.html;
      if (badge.title) /** @type {HTMLElement} */ (slot.firstElementChild).title = badge.title;
      if (fresh && card.isConnected) {
        const s = slot;
        requestAnimationFrame(() => s.classList.add('on'));
      } else {
        slot.classList.add('on');
      }
    } else if (slot && !slot.classList.contains('gone')) {
      slot.classList.add('gone');
      slot.classList.remove('on');
      const s = slot;
      window.setTimeout(() => s.remove(), 140);
    }
  };

  /**
   * Drop the index entries and derived data of `paths`.
   * The files themselves stay where they are.
   * @param {string[]} paths
   */
  const forgetDocs = async (paths) => {
    if (!store || !manifest) return;
    for (const p of paths) {
      const entry = manifest.docs[p];
      if (!entry) continue;
      delete manifest.docs[p];
      ingest?.dropQueued(p);
      // Identical files share a hash and therefore a sidecar, so the data files go only with the last reference to it.
      const shared = Object.values(manifest.docs).some((e2) => e2.hash === entry.hash);
      if (entry.hash && !shared) {
        await engine.removeDoc(entry.hash).catch(() => { });
        await Promise.all([
          store.deleteSidecar(entry.hash), store.deleteSidecarBackup(entry.hash), store.deleteThumb(entry.hash), store.deletePageRasters(entry.hash),
          store.deleteRecords(entry.hash),
        ]).catch(() => { });
        sessions.invalidate(entry.hash);
      }
    }
    await store.writeManifest(manifest);
    syncJob();
  };

  /**
   * Delete a copy the app made in the folder, with its tab and saved data.
   * @param {string} relPath
   */
  const removeJustAdded = async (relPath) => {
    if (!store || !manifest) return;
    if (!(await store.ensureWritable())) {
      viewer._showToast(`Couldn't remove “${titleOf(relPath)}” — editing ${store.root.name} wasn't allowed.`);
      return;
    }
    const name = titleOf(relPath);
    const folderName = store.root.name;
    const entry = manifest.docs[relPath];
    const openIdx = viewer._tabs.findIndex((t) => ownsTab(t) && (t.libraryRelPath === relPath || (entry?.hash && t.libraryHash === entry.hash)));
    if (openIdx >= 0) viewer._closeTab(openIdx);
    await forgetDocs([relPath]);
    try {
      await store.deleteSourceFile(relPath);
    } catch (err) {
      viewer._showToast(`Couldn't remove “${name}” — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the file could not be deleted'}.`);
    }
    justAdded = justAdded.filter((a) => a.relPath !== relPath);
    render();
    viewer._showToast(`Removed “${name}” from ${folderName}. The original is untouched.`);
  };

  /**
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   * @param {boolean} [draggable] - False for derived views (the Recent strip, a filtered grid).
   */
  const buildCard = (relPath, entry, draggable = true) => {
    const card = document.createElement('div');
    card.className = 'scribe-library-card';
    card.tabIndex = 0;
    card.dataset.relPath = relPath;
    card.dataset.key = relPath;
    if (!draggable) card.dataset.fixed = '';

    const img = document.createElement('img');
    img.className = 'thumb';
    img.alt = '';
    // Images are natively draggable.
    // Left on, a press-drag starts an HTML5 image drag that cancels the reorder gesture and lands in the file-drop handlers as a bogus import.
    img.draggable = false;
    card.appendChild(img);

    const cardBody = document.createElement('div');
    cardBody.className = 'body';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = titleOf(relPath);
    title.title = relPath;
    cardBody.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'meta';
    cardBody.appendChild(meta);
    card.appendChild(cardBody);
    itemParts.set(card, { img, body: cardBody, meta });
    updateCard(card, relPath, entry);
    return card;
  };

  /**
   * Per folder, the cover order its card showed when a drop landed, which redraws keep.
   * @type {Map<string, string[]>}
   */
  const coverOrder = new Map();

  /**
   * Counts, aggregates, the searchability tally, and cover entries for a folder.
   * `bytes` and `text` cover every depth, while the other fields cover direct children only.
   * @typedef {{docs: number, subdirs: number, pages: number, bytes: number, added: number, lastOpened: number,
   *   text: TextTally, covers: import('./libraryStore.js').LibraryDocEntry[]}} DirStats
   */
  /**
   * A folder's tallies over its direct children.
   * `bytes` and `text` alone cover every depth.
   * @param {string} dirPath
   * @param {import('./libraryStore.js').LibraryDocEntry[]} [except] - Children to leave out.
   * @returns {DirStats}
   */
  const dirStatsOf = (dirPath, except = []) => {
    /** @type {DirStats} */
    const stats = {
      docs: 0,
      subdirs: 0,
      pages: 0,
      bytes: 0,
      added: 0,
      lastOpened: 0,
      text: {
        active: false, left: 0, queued: 0, queuedPages: 0, failed: 0, noText: 0, lowQuality: 0, done: false,
      },
      /** @type {import('./libraryStore.js').LibraryDocEntry[]} */
      covers: [],
    };
    if (!manifest) return stats;
    if (tallying && !except.length) {
      if (!dirStatsAll) {
        /** @type {Map<string, typeof stats & {names: string[], first: LibraryDocEntry[], latest: number, newestNames: string[], newest: LibraryDocEntry[], held: ?LibraryDocEntry[]}>} */
        const all = new Map();
        /** @param {string} dir */
        const statsFor = (dir) => {
          let found = all.get(dir);
          if (!found) {
            found = {
              ...stats, text: { ...stats.text }, covers: [], names: [], first: [], latest: 0, newestNames: [], newest: [], held: coverOrder.has(dir) ? [] : null,
            };
            all.set(dir, found);
          }
          return found;
        };
        /**
         * Keep `entry` among the `max` entries whose names sort first.
         * @param {string[]} names
         * @param {LibraryDocEntry[]} kept
         * @param {string} name
         * @param {LibraryDocEntry} entry
         * @param {number} max
         */
        const place = (names, kept, name, entry, max) => {
          if (names.length >= max && nameCollator.compare(name, names[names.length - 1]) >= 0) return;
          let i = names.length;
          while (i > 0 && nameCollator.compare(name, names[i - 1]) < 0) i--;
          names.splice(i, 0, name);
          kept.splice(i, 0, entry);
          if (names.length > max) {
            names.length = max;
            kept.length = max;
          }
        };
        for (const [p, entry] of Object.entries(manifest.docs)) {
          const cut = p.lastIndexOf('/');
          const found = statsFor(cut < 0 ? '' : p.slice(0, cut));
          found.docs++;
          found.pages += entry.pageCount || 0;
          if (entry.added > found.added) found.added = entry.added;
          if (entry.lastOpened > found.lastOpened) found.lastOpened = entry.lastOpened;
          const ring = textRingOf(p, entry);
          for (let at = cut; at > 0; at = p.lastIndexOf('/', at - 1)) {
            const above = statsFor(p.slice(0, at));
            above.bytes += entry.size || 0;
            if (ring) tallyTextRing(above.text, ring, entry);
          }
          // Keep 6 by name so at least 3 remain after excluding up to 3 latest drag arrivals.
          const name = cut < 0 ? p : p.slice(cut + 1);
          place(found.names, found.first, name, entry, 6);
          const arrived = entry.arrived ?? 0;
          if (arrived > found.latest) {
            found.latest = arrived;
            found.newestNames = [];
            found.newest = [];
          }
          if (arrived && arrived === found.latest) place(found.newestNames, found.newest, name, entry, 3);
          if (found.held) found.held.push(entry);
        }
        for (const dir of manifest.dirs ?? []) {
          const cut = dir.lastIndexOf('/');
          statsFor(cut < 0 ? '' : dir.slice(0, cut)).subdirs++;
        }
        for (const [dir, found] of all) {
          const byName = found.first.filter((entry) => !found.newest.includes(entry));
          /** @type {LibraryDocEntry[]} */
          const kept = [];
          for (const hash of (found.held ? coverOrder.get(dir) : null) ?? []) {
            const child = /** @type {LibraryDocEntry[]} */ (found.held).find((entry) => entry.hash === hash);
            if (child) kept.push(child);
          }
          found.covers = (kept.length ? [...new Set([...kept, ...found.newest, ...byName])] : [...byName.slice(0, 3 - found.newest.length), ...found.newest]).slice(0, 3);
        }
        dirStatsAll = all;
      }
      return dirStatsAll.get(dirPath) ?? stats;
    }
    /** @type {Array<[string, import('./libraryStore.js').LibraryDocEntry]>} */
    const children = [];
    for (const [p, entry] of Object.entries(manifest.docs)) {
      if (except.includes(entry)) continue;
      if (p.startsWith(`${dirPath}/`)) {
        stats.bytes += entry.size || 0;
        const ring = textRingOf(p, entry);
        if (ring) tallyTextRing(stats.text, ring, entry);
      }
      const cut = p.lastIndexOf('/');
      if ((cut < 0 ? '' : p.slice(0, cut)) !== dirPath) continue;
      children.push([p, entry]);
      stats.docs++;
      stats.pages += entry.pageCount || 0;
      if (entry.added > stats.added) stats.added = entry.added;
      if (entry.lastOpened > stats.lastOpened) stats.lastOpened = entry.lastOpened;
    }
    for (const dir of manifest.dirs ?? []) {
      const cut = dir.lastIndexOf('/');
      if ((cut < 0 ? '' : dir.slice(0, cut)) === dirPath) stats.subdirs++;
    }
    // Name order keeps the strip from reshuffling whenever the sort mode changes.
    // After a drop the strip keeps the order its landing showed.
    // Otherwise the latest drag arrivals go last, where a drop draws them.
    children.sort(([a], [b]) => nameCollator.compare(titleOf(a), titleOf(b)));
    const latest = Math.max(0, ...children.map(([, entry]) => entry.arrived ?? 0));
    const newest = latest ? children.filter(([, entry]) => entry.arrived === latest).slice(0, 3) : [];
    const byName = children.filter((child) => !newest.includes(child));
    /** @type {typeof children} */
    const kept = [];
    for (const hash of coverOrder.get(dirPath) ?? []) {
      const child = children.find(([, entry]) => entry.hash === hash);
      if (child) kept.push(child);
    }
    const ordered = kept.length ? [...new Set([...kept, ...newest, ...byName])] : [...byName.slice(0, 3 - newest.length), ...newest];
    stats.covers = ordered.slice(0, 3).map(([, entry]) => entry);
    return stats;
  };

  /**
   * The key of a document's cover paper until the document has a hash, by its manifest entry.
   * @type {WeakMap<import('./libraryStore.js').LibraryDocEntry, string>}
   */
  const unhashedPaperKeys = new WeakMap();
  let unhashedPaperSeq = 0;

  /**
   * Draw a folder with its first covers tucked inside.
   * @param {import('./libraryStore.js').LibraryDocEntry[]} covers
   * @param {boolean} [mini] - Draw at the List view's thumbnail-slot size, with two covers.
   * @param {import('./libraryStore.js').LibraryDocEntry[]} [reserved] - Documents a drag carries over the folder, drawn last as reserved slots.
   */
  const buildFold = (covers, mini = false, reserved = []) => {
    const [w, h, pw, ph, gap, tops] = mini ? [40, 32, 14, 18, 4, [8, 7, 8]] : [150, 68, 40, 52, 6, [11, 9, 12]];
    const incoming = reserved.slice(0, mini ? 2 : 3);
    const papers = [...covers.slice(0, (mini ? 2 : 3) - incoming.length), ...incoming];
    const fold = document.createElement('span');
    fold.className = mini ? 'scribe-library-fold mini' : 'scribe-library-fold';
    // The back panel and its tab are one path, so the tab's shoulder meets the panel without a seam.
    const r = mini ? 2.5 : 4;
    const tabLen = Math.round(w * 0.29) - r - 4;
    const shoulder = mini ? '2 2.5' : '3.4 4.5';
    fold.innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><path d="M.5 ${h - 3.5}V${r + 1.5}a${r} ${r} 0 0 1 ${r}-${r}h${tabLen}`
      + `a${r} ${r} 0 0 1 3.1 1.5l${shoulder}H${w - 0.5 - r}a${r} ${r} 0 0 1 ${r} ${r}V${h - 3.5}a3 3 0 0 1-3 3H3.5a3 3 0 0 1-3-3z"/></svg>`;
    const lift = [tops, [tops[0], tops[2]], [tops[1]]][3 - papers.length] ?? [];
    const left0 = (w - (papers.length * pw + (papers.length - 1) * gap)) / 2;
    papers.forEach((entry, i) => {
      const paper = document.createElement('span');
      paper.className = i >= papers.length - incoming.length ? 'paper reserved' : 'paper';
      let key = entry.hash;
      if (!key) {
        key = unhashedPaperKeys.get(entry) ?? `:${++unhashedPaperSeq}`;
        unhashedPaperKeys.set(entry, key);
      }
      paper.dataset.paper = key;
      const x = ((left0 + i * (pw + gap)) / w) * 100;
      const y = (lift[i] / h) * 100;
      paper.style.cssText = `left:${x.toFixed(4)}%;top:${y.toFixed(4)}%;width:${((pw / w) * 100).toFixed(4)}%;height:${((ph / h) * 100).toFixed(4)}%;`;
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      setThumbSrc(img, entry);
      paper.appendChild(img);
      fold.appendChild(paper);
    });
    const front = document.createElement('span');
    front.className = 'front';
    fold.appendChild(front);
    return fold;
  };

  /**
   * Bring the fold in `strip` to the state of `fold`, animating the change.
   * Papers are matched by document, so a paper in both slides to its new slot and the rest fade in or out where they sit.
   * @param {HTMLElement} strip
   * @param {HTMLElement} fold
   */
  const morphFold = (strip, fold) => {
    const old = strip.firstElementChild;
    if (!old || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      strip.replaceChildren(fold);
      return;
    }
    /** @param {Element} paper */
    const keyOf = (paper) => `${/** @type {HTMLElement} */ (paper).dataset.paper}${paper.classList.contains('reserved') ? ':reserved' : ''}`;
    // Two papers can share a key, as two copies of one file do, so each standing paper is matched once and every other one leaves.
    const leaving = /** @type {HTMLElement[]} */ ([...old.querySelectorAll('.paper:not(.leaving)')]);
    /** @type {HTMLElement[]} */
    const arriving = [];
    /** @type {Array<[HTMLElement, string, string]>} */
    const sliding = [];
    // The standing fold stays in place and takes the new papers, so its flap eases into the drop state's tilt.
    const front = /** @type {HTMLElement} */ (old.querySelector('.front'));
    for (const el of fold.querySelectorAll('.paper')) {
      const paper = /** @type {HTMLElement} */ (el);
      const at = leaving.findIndex((standing) => keyOf(standing) === keyOf(paper));
      if (at < 0) {
        paper.style.opacity = '0';
        front.before(paper);
        arriving.push(paper);
        continue;
      }
      const [was] = leaving.splice(at, 1);
      if (was.style.left !== paper.style.left || was.style.top !== paper.style.top) sliding.push([was, paper.style.left, paper.style.top]);
    }
    for (const paper of leaving) paper.classList.add('leaving');
    // A layout read commits the arrivals' start opacity before the transitions arm.
    old.getBoundingClientRect();
    for (const paper of arriving) paper.style.opacity = '';
    for (const [paper, left, top] of sliding) {
      paper.style.left = left;
      paper.style.top = top;
    }
    for (const paper of leaving) paper.style.opacity = '0';
    setTimeout(() => { for (const paper of leaving) paper.remove(); }, 200);
  };

  /**
   * Folders a drop is landing in, each with the documents still in flight.
   * @type {Map<string, import('./libraryStore.js').LibraryDocEntry[]>}
   */
  const landings = new Map();

  /**
   * The last move while it can still be undone.
   * When the destination is not in the current view, `slot` records the vacated folder or document position where a placeholder shows the undo line.
   * @type {?{dir: string, moves: LibraryMove[], slot: ?{kind: 'dir' | 'doc', dir: string, index: number, name: string, texts: string[], to: string}}}
   */
  let undoInfo = null;
  let undoTimer = 0;
  const clearUndo = () => {
    window.clearTimeout(undoTimer);
    undoTimer = 0;
    undoInfo = null;
  };

  // The vacated slot's key starts with NUL, which no path can contain.
  const VACATED = '\u0000vacated';
  const vacatedHere = () => (undoInfo?.slot && undoInfo.slot.kind === 'dir' && undoInfo.slot.dir === currentDir ? undoInfo.slot : null);
  const vacatedDocHere = () => (undoInfo?.slot && undoInfo.slot.kind === 'doc' && undoInfo.slot.dir === currentDir ? undoInfo.slot : null);
  /**
   * @param {Array<[string, import('./libraryStore.js').LibraryDocEntry]>} shown
   * @returns {Array<[string, import('./libraryStore.js').LibraryDocEntry] | string>}
   */
  const withVacatedDoc = (shown) => {
    const slot = vacatedDocHere();
    if (!slot) return shown;
    /** @type {Array<[string, import('./libraryStore.js').LibraryDocEntry] | string>} */
    const out = shown.slice();
    out.splice(Math.max(0, Math.min(slot.index, out.length)), 0, VACATED);
    return out;
  };
  /** @param {string[]} dirs */
  const withVacated = (dirs) => {
    const slot = vacatedHere();
    if (!slot) return dirs;
    const out = dirs.slice();
    out.splice(Math.max(0, Math.min(slot.index, out.length)), 0, VACATED);
    return out;
  };
  /** @param {string[]} dirs */
  const foldersLabel = (dirs) => (dirs.length ? `Folders · ${dirs.length}` : 'Folders');

  /**
   * Candidate undo-line texts, widest first, keyed by each line's text span.
   * @type {WeakMap<Element, string[]>}
   */
  const liveTexts = new WeakMap();

  /**
   * Set each undo line in `hosts` to the widest candidate text that fits on one line beside the Undo button.
   * @param {Iterable<Element>} hosts
   */
  const fitLiveLines = (hosts) => {
    for (const host of hosts) {
      const t = host.querySelector(':scope > .t');
      const texts = t ? liveTexts.get(t) : undefined;
      if (!(host instanceof HTMLElement) || !(t instanceof HTMLElement) || !texts || !host.clientWidth) continue;
      host.classList.remove('bare');
      const fits = () => t.scrollWidth <= t.clientWidth && host.scrollWidth <= host.clientWidth;
      for (const text of texts) {
        t.textContent = text;
        if (fits()) break;
      }
      const undo = host.querySelector(':scope > .undo');
      if (undo instanceof HTMLElement) undo.title = fits() ? '' : texts[0];
      if (!fits()) host.classList.add('bare');
    }
  };

  /**
   * Populate `host` with an undo status line and Undo button.
   * @param {HTMLElement} host
   * @param {string[]} texts - Candidate labels from widest to narrowest, with the first also used as the tooltip.
   */
  const fillUndoLine = (host, texts) => {
    const t = document.createElement('span');
    t.className = 't';
    [t.textContent] = texts;
    [t.title] = texts;
    liveTexts.set(t, texts);
    host.appendChild(t);
    const sep = document.createElement('span');
    sep.textContent = '·';
    host.appendChild(sep);
    const undo = document.createElement('span');
    undo.className = 'undo';
    undo.textContent = 'Undo';
    undo.setAttribute('role', 'button');
    undo.tabIndex = 0;
    undo.addEventListener('pointerdown', (e) => e.stopPropagation());
    undo.addEventListener('click', (e) => {
      e.stopPropagation();
      undoMoves();
    });
    undo.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        undoMoves();
      }
    });
    host.appendChild(undo);
    if (host.isConnected) fitLiveLines([host]);
  };

  const slotTooltip = () => (undoInfo ? undoInfo.moves.map((m) => titleOf(m.from)).join('\n') : '');

  const buildVacatedCard = () => {
    const slot = /** @type {NonNullable<ReturnType<typeof vacatedHere>>} */ (vacatedHere());
    const card = document.createElement('div');
    card.className = 'scribe-library-card folder vacated';
    card.dataset.key = VACATED;
    const strip = document.createElement('div');
    strip.className = 'fstrip';
    strip.appendChild(buildFold([]));
    card.appendChild(strip);
    const cardBody = document.createElement('div');
    cardBody.className = 'body';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = slot.name;
    title.title = slotTooltip();
    cardBody.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'meta live';
    fillUndoLine(meta, slot.texts);
    cardBody.appendChild(meta);
    card.appendChild(cardBody);
    return card;
  };

  const buildVacatedRow = () => {
    const slot = /** @type {NonNullable<ReturnType<typeof vacatedHere>>} */ (vacatedHere());
    const comfortable = viewMode === 'list';
    const row = document.createElement('div');
    row.className = comfortable ? 'scribe-library-row cf folder vacated' : 'scribe-library-row folder vacated';
    row.dataset.key = VACATED;
    const nm = document.createElement('span');
    nm.className = 'nm';
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = slot.name;
    title.title = slotTooltip();
    if (comfortable) {
      const thumb = document.createElement('span');
      thumb.className = 'fthumb';
      thumb.appendChild(buildFold([], true));
      nm.appendChild(thumb);
      const stack = document.createElement('span');
      stack.className = 'tt';
      stack.appendChild(title);
      const line = document.createElement('span');
      line.className = 'm2 live';
      fillUndoLine(line, slot.texts);
      stack.appendChild(line);
      nm.appendChild(stack);
    } else {
      const icon = document.createElement('span');
      icon.className = 'fi';
      icon.innerHTML = FOLDER_SVG;
      nm.append(icon, title);
      const line = document.createElement('span');
      line.className = 'cnt live';
      fillUndoLine(line, slot.texts);
      nm.appendChild(line);
    }
    row.appendChild(nm);
    for (let i = 0; i < 4; i++) {
      const cell = document.createElement('span');
      cell.className = 'none';
      cell.textContent = '—';
      row.appendChild(cell);
    }
    return row;
  };

  const buildVacatedDocCard = () => {
    const slot = /** @type {NonNullable<ReturnType<typeof vacatedDocHere>>} */ (vacatedDocHere());
    const card = document.createElement('div');
    card.className = 'scribe-library-card vacated doc';
    card.dataset.key = VACATED;
    const img = document.createElement('img');
    img.className = 'thumb';
    img.alt = '';
    img.draggable = false;
    const entry = manifest?.docs[slot.to];
    if (entry) setThumbSrc(img, entry);
    card.appendChild(img);
    const cardBody = document.createElement('div');
    cardBody.className = 'body';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = slot.name;
    title.title = slotTooltip();
    cardBody.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'meta live';
    fillUndoLine(meta, slot.texts);
    cardBody.appendChild(meta);
    card.appendChild(cardBody);
    return card;
  };

  const buildVacatedDocRow = () => {
    const slot = /** @type {NonNullable<ReturnType<typeof vacatedDocHere>>} */ (vacatedDocHere());
    const comfortable = viewMode === 'list';
    const row = document.createElement('div');
    row.className = comfortable ? 'scribe-library-row cf vacated doc' : 'scribe-library-row vacated doc';
    row.dataset.key = VACATED;
    const nm = document.createElement('span');
    nm.className = 'nm';
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = slot.name;
    title.title = slotTooltip();
    if (comfortable) {
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      const entry = manifest?.docs[slot.to];
      if (entry) setThumbSrc(img, entry);
      nm.appendChild(img);
      const stack = document.createElement('span');
      stack.className = 'tt';
      stack.appendChild(title);
      const line = document.createElement('span');
      line.className = 'm2 live';
      fillUndoLine(line, slot.texts);
      stack.appendChild(line);
      nm.appendChild(stack);
    } else {
      nm.appendChild(title);
      const line = document.createElement('span');
      line.className = 'cnt live';
      fillUndoLine(line, slot.texts);
      nm.appendChild(line);
    }
    row.appendChild(nm);
    for (let i = 0; i < (comfortable ? 4 : 5); i++) {
      const cell = document.createElement('span');
      cell.className = 'none';
      cell.textContent = '—';
      row.appendChild(cell);
    }
    return row;
  };

  /**
   * Fill a folder's summary line with its tallies.
   * Shows the undo line instead when a recent drop into `dirPath` can still be undone.
   * @param {HTMLElement} host
   * @param {string} dirPath
   * @param {ReturnType<typeof dirStatsOf>} stats
   * @param {boolean} [card] - Format for a folder card, showing count and size.
   */
  const fillFolderLine = (host, dirPath, stats, card = false) => {
    host.textContent = '';
    host.classList.remove('live');
    host.removeAttribute('title');
    if (undoInfo && undoInfo.dir === dirPath) {
      host.classList.add('live');
      const dirs = undoInfo.moves.filter((m) => m.kind === 'dir').length;
      const count = undoInfo.moves.length;
      fillUndoLine(host, dirs === count ? [`Moved ${dirs} folder${dirs === 1 ? '' : 's'}`, `${dirs} folder${dirs === 1 ? '' : 's'}`, 'Moved'] : [`Moved ${count} here`, `${count} moved`, 'Moved']);
      return;
    }
    if (card) {
      const facts = [];
      if (stats.docs) facts.push(`${countFormat.format(stats.docs)} ${form === 'column' ? 'doc' : 'document'}${stats.docs === 1 ? '' : 's'}`);
      else if (stats.subdirs) facts.push(`${countFormat.format(stats.subdirs)} folder${stats.subdirs === 1 ? '' : 's'}`);
      if (stats.bytes) facts.push(fmtBytes(stats.bytes, 2));
      appendFacts(host, facts.length ? facts : ['Empty']);
      return;
    }
    const parts = [];
    if (stats.docs) parts.push(`${countFormat.format(stats.docs)} document${stats.docs === 1 ? '' : 's'}`);
    if (stats.subdirs) parts.push(`${countFormat.format(stats.subdirs)} folder${stats.subdirs === 1 ? '' : 's'}`);
    const base = document.createElement('span');
    base.textContent = parts.length ? parts.join(' · ') : 'Empty';
    host.appendChild(base);
  };

  /**
   * Refresh everything a folder card shows, leaving the shell in place.
   * A folder's covers and tallies come from its children, so this runs whenever any of them change.
   * @param {HTMLElement} card
   * @param {string} dirPath
   */
  const updateFolderCard = (card, dirPath) => {
    const parts = /** @type {{strip: HTMLElement, meta: HTMLElement}} */ (itemParts.get(card));
    card.classList.toggle('selected', selectedPaths.has(`${dirPath}/`));
    // The files may already have moved, so the tallies leave out the documents in flight.
    const inFlight = landings.get(dirPath);
    const stats = dirStatsOf(dirPath, inFlight);
    if (inFlight) {
      card.classList.add('drop');
      previewFolder(card, dirPath, inFlight);
    } else {
      morphFold(parts.strip, buildFold(stats.covers));
    }
    syncDirRing(card, dirPath, stats.text);
    fillFolderLine(parts.meta, dirPath, stats, true);
    // The `.own` state lingers after the drag ends, so an in-place render during that window must not overwrite "Already here".
    if (card.classList.contains('own')) markOwnFolder(card);
  };

  /**
   * @param {HTMLElement} elem
   * @param {string} dirPath
   * @param {import('./libraryStore.js').LibraryDocEntry[]} entries
   */
  const previewFolder = (elem, dirPath, entries) => {
    const isCard = elem.classList.contains('scribe-library-card');
    const stats = dirStatsOf(dirPath);
    const strip = /** @type {?HTMLElement} */ (isCard ? elem.querySelector(':scope > .fstrip') : elem.querySelector('.nm > .fthumb'));
    if (strip) morphFold(strip, buildFold(stats.covers.filter((entry) => !entries.includes(entry)), !isCard, entries));
  };

  /**
   * Show "Already here" in a folder card or row's summary slot.
   * @param {HTMLElement} elem
   */
  const markOwnFolder = (elem) => {
    const isCard = elem.classList.contains('scribe-library-card');
    const host = /** @type {HTMLElement} */ (isCard ? elem.querySelector(':scope > .body > .meta') : elem.querySelector(viewMode === 'list' ? '.nm .m2' : '.nm .cnt'));
    host.textContent = '';
    host.removeAttribute('title');
    host.classList.add('live');
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = 'Already here';
    host.appendChild(t);
  };

  /**
   * @param {string} dirPath
   * @param {import('./libraryStore.js').LibraryDocEntry[]} entries
   */
  const startLanding = (dirPath, entries) => {
    landings.set(dirPath, entries);
  };

  /**
   * Record a landed move and show where it can be taken back.
   * @param {string} dirPath - The destination.
   * @param {LibraryMove[]} moves - Empty when nothing moved.
   * @param {string} fromDir - The directory the items came from.
   */
  const finishLanding = (dirPath, moves, fromDir) => {
    landings.delete(dirPath);
    const elem = folderElemOf(dirPath);
    const redraw = () => {
      if (elem) (elem.classList.contains('scribe-library-card') ? updateFolderCard : updateFolderRow)(elem, dirPath);
    };
    if (!moves.length) {
      elem?.classList.remove('drop');
      redraw();
      return;
    }
    if (elem) {
      for (const paper of elem.querySelectorAll('.paper.reserved')) {
        const img = /** @type {?HTMLImageElement} */ (paper.querySelector('img'));
        if (img) {
          img.style.opacity = '1';
          img.style.filter = 'none';
        }
        paper.classList.remove('reserved');
      }
      if (elem.querySelector('.scribe-library-fold')) coverOrder.set(dirPath, [...elem.querySelectorAll('.paper:not(.leaving)')].sort((a, b) => parseFloat(/** @type {HTMLElement} */(a).style.left) - parseFloat(/** @type {HTMLElement} */(b).style.left)).map((paper) => /** @type {HTMLElement} */(paper).dataset.paper ?? ''));
      elem.classList.add('landed');
      elem.classList.remove('drop');
    }
    const priorDir = undoInfo?.dir;
    clearUndo();
    const firstDir = moves.find((m) => m.kind === 'dir');
    const firstDoc = moves.find((m) => m.kind === 'doc');
    const rootName = store?.root.name ?? opts.name;
    const nowIn = [`Now in ${[rootName, ...(dirPath ? dirPath.split('/') : [])].join(' › ')}`, `In ${dirPath ? dirPath.slice(dirPath.lastIndexOf('/') + 1) : rootName}`, 'Moved'];
    const dirCount = moves.filter((m) => m.kind === 'dir').length;
    const docCount = moves.length - dirCount;
    const tally = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    const slotName = moves.length === 1 ? titleOf(moves[0].from)
      : dirCount && docCount ? `${tally(dirCount, 'folder')} and ${tally(docCount, 'document')}`
        : dirCount ? tally(dirCount, 'folder') : tally(docCount, 'document');
    /** @type {NonNullable<typeof undoInfo>['slot']} */
    let slot = null;
    // Match by path instead of checking `elem`, because a destination in the current view may be unmounted while scrolled out of its band.
    const destShown = (dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '') === currentDir;
    if (!destShown && fromDir === currentDir) {
      if (firstDir) {
        slot = {
          kind: 'dir', dir: fromDir, index: firstDir.index, name: slotName, texts: nowIn, to: firstDir.to,
        };
      } else if (firstDoc) {
        // Grouped grids have no `main-grid` band, so they skip the vacated placeholder.
        const gridItems = bands.find((b) => b.host.dataset.band === 'main-grid')?.items ?? [];
        const rows = viewMode === 'grid' ? [] : [...body.querySelectorAll('[data-band="rows"] > .scribe-library-row:not(.folder):not(.vacated)')];
        const index = viewMode === 'grid'
          ? gridItems.findIndex((item) => Array.isArray(item) && item[0] === firstDoc.from)
          : rows.findIndex((r) => /** @type {HTMLElement} */(r).dataset.relPath === firstDoc.from);
        if (viewMode !== 'grid' || index >= 0) {
          slot = {
            kind: 'doc', dir: fromDir, index: Math.max(0, index), name: slotName, texts: nowIn, to: firstDoc.to,
          };
        }
      }
    }
    undoInfo = { dir: dirPath, moves, slot };
    // The folder that showed the last drop's undo line goes back to its tallies, so its Undo cannot take back this drop instead.
    const prior = priorDir !== undefined && priorDir !== dirPath ? folderElemOf(priorDir) : null;
    if (prior) (prior.classList.contains('scribe-library-card') ? updateFolderCard : updateFolderRow)(prior, prior.dataset.dirTarget ?? '');
    undoTimer = window.setTimeout(() => {
      clearUndo();
      // Only a render removes a vacated slot.
      drag.renderWithSlide();
    }, 8000);
    if (elem) {
      window.setTimeout(() => {
        elem.classList.remove('landed');
        redraw();
      }, 420);
    }
  };

  /** @param {string} dirPath */
  const folderElemOf = (dirPath) => /** @type {?HTMLElement} */(body.querySelector(`.scribe-library-card.folder[data-dir-target="${CSS.escape(dirPath)}"], .scribe-library-row.folder[data-dir-target="${CSS.escape(dirPath)}"]`));

  /** Take back the move the undo line stands for. */
  const undoMoves = async () => {
    const info = undoInfo;
    if (!info || !store || !manifest || fsOpBusy) return;
    const openStore = store;
    const openManifest = manifest;
    const queue = ingest;
    clearUndo();
    const order = coverOrder.get(info.dir);
    if (order) coverOrder.set(info.dir, order.filter((hash) => !info.moves.some((move) => move.kind === 'doc' && move.hash === hash)));
    const host = folderElemOf(info.dir);
    /** @type {Map<string, DOMRect>} */
    const starts = new Map();
    if (host) {
      for (const paper of host.querySelectorAll('.paper[data-paper]')) starts.set(/** @type {HTMLElement} */(paper).dataset.paper ?? '', paper.getBoundingClientRect());
      const fold = host.querySelector('.scribe-library-fold');
      if (fold) starts.set('', fold.getBoundingClientRect());
    }
    /** @type {Array<{hash: string, relPath: string}>} */
    const restored = [];
    /** @type {string[]} */
    const restoredDirs = [];
    /** @type {Array<[string, string]>} */
    const pairs = [];
    if (!(await openStore.ensureWritable())) {
      viewer._showToast(`Couldn't move them back — editing ${openStore.root.name} wasn't allowed.`);
      // The undo is spent, so a render takes away its line and any vacated slot.
      drag.renderWithSlide();
      return;
    }
    fsOpBusy = true;
    if (queue) queue.paused = true;
    let partial = false;
    for (const move of info.moves) {
      const cut = move.from.lastIndexOf('/');
      const backDir = cut < 0 ? '' : move.from.slice(0, cut);
      if (move.kind === 'dir') {
        try {
          // The folder takes its old name back, unless something else took it meanwhile.
          const back = await openStore.moveDir(move.to, backDir, titleOf(move.from));
          pairs.push(...rekeyDirRecords(move.to, back.relPath, back.mtimes));
          selectedPaths.add(`${back.relPath}/`);
          restoredDirs.push(back.relPath);
        } catch (err) {
          partial = true;
          viewer._showToast(`Couldn't move “${titleOf(move.to)}” back — ${err instanceof Error ? err.message : 'the folder could not be moved'}.`);
        }
        continue;
      }
      const entry = openManifest.docs[move.to];
      if (!entry) continue;
      try {
        const back = await openStore.moveFile(move.to, backDir);
        delete openManifest.docs[move.to];
        openManifest.docs[back.relPath] = entry;
        queue?.rekeyPath(move.to, back.relPath);
        pairs.push([move.to, back.relPath]);
        entry.mtime = back.mtime ?? entry.mtime;
        if (move.arrivedBefore) entry.arrived = move.arrivedBefore;
        else delete entry.arrived;
        selectedPaths.add(back.relPath);
        restored.push({ hash: entry.hash, relPath: back.relPath });
      } catch (err) {
        viewer._showToast(`Couldn't move “${titleOf(move.to)}” back — ${err instanceof Error ? err.message : 'the file could not be moved'}.`);
      }
    }
    try {
      await openStore.writeManifest(openManifest);
    } catch {
      saveManifestSoon();
    }
    await moveDetails(pairs);
    if (queue) queue.paused = false;
    // A failed folder transfer may have left a partial tree, and a scan reconciles whatever state the disk is in.
    if (partial) await queue?.scan().catch(() => { });
    fsOpBusy = false;
    queue?.start();
    const now = folderElemOf(info.dir);
    if (now) (now.classList.contains('scribe-library-card') ? updateFolderCard : updateFolderRow)(now, info.dir);
    drag.renderWithSlide();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const dir of restoredDirs) folderElemOf(dir)?.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: FOLDER_FLY_MS, easing: 'ease' });
    /** @type {Parameters<typeof flyCopies>[0]} */
    const flights = [];
    /** @type {HTMLImageElement[]} */
    const hidden = [];
    for (const { hash, relPath } of restored) {
      const card = /** @type {?HTMLElement} */ (body.querySelector(`[data-band="main-grid"] > [data-rel-path="${CSS.escape(relPath)}"]`));
      const img = /** @type {?HTMLImageElement} */ (card?.querySelector('img.thumb') ?? null);
      const from = starts.get(hash) ?? starts.get('');
      if (!img || !from) continue;
      img.style.opacity = '0';
      hidden.push(img);
      flights.push({
        img, from: { left: from.left, top: from.top, width: from.width, height: from.height }, to: img.getBoundingClientRect(), fit: 'contain',
      });
    }
    await flyCopies(flights, FOLDER_FLY_MS);
    for (const img of hidden) img.style.opacity = '';
  };

  /**
   * A subdirectory as a grid card.
   * Folders are keyed in the selection set as `path/`, so the trailing slash keeps them apart from document paths.
   * @param {string} dirPath
   */
  const buildFolderCard = (dirPath) => {
    const card = document.createElement('div');
    card.className = 'scribe-library-card folder';
    card.tabIndex = 0;
    card.dataset.relPath = `${dirPath}/`;
    card.dataset.key = `${dirPath}/`;
    card.dataset.dirTarget = dirPath;

    const strip = document.createElement('div');
    strip.className = 'fstrip';
    card.appendChild(strip);

    const cardBody = document.createElement('div');
    cardBody.className = 'body';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = dirPath.split('/').pop() || dirPath;
    title.title = dirPath;
    cardBody.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'meta';
    cardBody.appendChild(meta);
    card.appendChild(cardBody);
    itemParts.set(card, { strip, meta });
    updateFolderCard(card, dirPath);
    return card;
  };

  /**
   * A non-PDF file as an inert grid card.
   * @param {string} relPath
   */
  const buildOtherCard = (relPath) => {
    const name = relPath.split('/').pop() || relPath;
    const card = document.createElement('div');
    card.className = 'scribe-library-card other';
    card.tabIndex = 0;
    card.dataset.relPath = relPath;
    card.dataset.key = relPath;
    card.classList.toggle('selected', selectedPaths.has(relPath));
    card.title = 'Not a PDF — Scribe can’t open it';

    const icon = document.createElement('div');
    icon.className = 'fthumb';
    icon.innerHTML = `<span class="fi">${FILE_SVG}</span>`;
    card.appendChild(icon);

    const cardBody = document.createElement('div');
    cardBody.className = 'body';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = name;
    cardBody.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'meta';
    const extBadge = document.createElement('span');
    extBadge.className = 'scribe-library-badge';
    const dot = name.lastIndexOf('.');
    extBadge.textContent = dot > 0 ? name.slice(dot + 1).toUpperCase() : 'FILE';
    meta.appendChild(extBadge);
    cardBody.appendChild(meta);
    card.appendChild(cardBody);
    return card;
  };

  /**
   * Refresh everything a doc row's cells show from `entry`, leaving the shell and its listeners in place.
   * @param {HTMLElement} row
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const updateRow = (row, relPath, entry) => {
    const parts = /** @type {{nm: HTMLElement, img?: HTMLImageElement, stack?: HTMLElement, glyph?: ?HTMLElement, note?: ?HTMLElement}} */ (itemParts.get(row));
    const comfortable = viewMode === 'list';
    row.classList.toggle('selected', selectedPaths.has(relPath));
    row.classList.toggle('showing', showingPaths.has(relPath));
    const feedback = !!revertFeedback && revertFeedback.relPath === relPath;
    const badgeInfo = badgeFor(entry);
    const ocrFileHtml = entry.ocrFileError ? '<span class="err">Text data not used</span>' : entry.ocrFile ? `<span>${entry.ocrFileNote ? 'Text data auto-aligned' : 'Text data attached'}</span>` : '';
    const badge = (badgeInfo ? badgeInfo.html : '') + (!feedback ? ocrFileHtml : '');
    const badgeTitle = badgeInfo?.title || entry.ocrFileError || entry.ocrFileNote || entry.ocrFile;
    // A portfolio's cover sheet is never shown, so its row carries the portfolio glyph where the thumbnail or page icon would sit.
    const { nm } = parts;
    if (!!entry.portfolio !== !!parts.glyph) {
      parts.glyph?.remove();
      parts.glyph = null;
      if (entry.portfolio) {
        const glyph = document.createElement('span');
        glyph.className = comfortable ? 'fthumb pf' : 'fi pf';
        glyph.innerHTML = comfortable ? `<span class="fi">${PORTFOLIO_SVG}</span>` : PORTFOLIO_SVG;
        nm.insertBefore(glyph, nm.firstChild);
        parts.glyph = glyph;
      }
      if (parts.img?.parentElement) parts.img.parentElement.style.display = entry.portfolio ? 'none' : '';
    }
    syncDocRing(row, relPath, entry);
    if (parts.img && parts.stack) {
      if (!entry.portfolio) setThumbSrc(parts.img, entry);
      parts.note?.remove();
      parts.note = null;
      if (badge || feedback) {
        const meta = document.createElement('span');
        meta.className = 'm2';
        if (badge) {
          meta.innerHTML = badge;
          if (badgeTitle) meta.title = badgeTitle;
        }
        if (feedback) fillRevertFeedback(meta);
        parts.stack.appendChild(meta);
        parts.note = meta;
      }
    }
    /** @param {number} t */
    const fmtDate = (t) => (t > 0
      ? listDateFormat.format(t)
      : '—');
    const cells = /** @type {HTMLElement[]} */ ([...row.children]);
    cells[1].className = entry.pageCount ? 'num' : 'none';
    cells[1].textContent = entry.pageCount ? countFormat.format(entry.pageCount) : '—';
    cells[2].className = entry.size ? 'num' : 'none';
    cells[2].textContent = entry.size ? fmtBytes(entry.size) : '—';
    cells[3].className = entry.added > 0 ? 'dt' : 'none';
    cells[3].textContent = fmtDate(entry.added);
    cells[4].className = entry.lastOpened > 0 ? 'dt' : 'none';
    cells[4].textContent = fmtDate(entry.lastOpened);
    if (!comfortable) {
      const statusCell = cells[5];
      statusCell.removeAttribute('title');
      if (feedback) {
        statusCell.className = '';
        statusCell.textContent = '';
        fillRevertFeedback(statusCell);
      } else if (badge) {
        statusCell.className = '';
        statusCell.innerHTML = badge;
        if (badgeTitle) statusCell.title = badgeTitle;
      } else {
        statusCell.className = 'none';
        statusCell.textContent = '—';
      }
    }
  };

  /**
   * One list row, in the comfortable (thumbnail) or compact layout per the current view mode.
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const buildRow = (relPath, entry) => {
    const comfortable = viewMode === 'list';
    const row = document.createElement('div');
    row.className = comfortable ? 'scribe-library-row cf' : 'scribe-library-row';
    row.tabIndex = 0;
    row.dataset.relPath = relPath;
    row.dataset.key = relPath;

    const nm = document.createElement('span');
    nm.className = 'nm';
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = titleOf(relPath);
    title.title = relPath;
    if (comfortable) {
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      const thumb = document.createElement('span');
      thumb.className = 'th';
      thumb.appendChild(img);
      nm.appendChild(thumb);
      const stack = document.createElement('span');
      stack.className = 'tt';
      stack.appendChild(title);
      nm.appendChild(stack);
      itemParts.set(row, { nm, img, stack });
    } else {
      nm.appendChild(title);
      itemParts.set(row, { nm });
    }
    row.appendChild(nm);
    for (let i = 0; i < (comfortable ? 4 : 5); i++) row.appendChild(document.createElement('span'));
    updateRow(row, relPath, entry);
    return row;
  };

  /**
   * Refresh everything a folder row's cells show, leaving the shell in place.
   * A folder's tallies come from its children, so this runs whenever any of them change.
   * @param {HTMLElement} row
   * @param {string} dirPath
   */
  const updateFolderRow = (row, dirPath) => {
    const parts = /** @type {{strip?: HTMLElement, meta: HTMLElement}} */ (itemParts.get(row));
    row.classList.toggle('selected', selectedPaths.has(`${dirPath}/`));
    const inFlight = landings.get(dirPath);
    const stats = dirStatsOf(dirPath, inFlight);
    if (inFlight) {
      row.classList.add('drop');
      previewFolder(row, dirPath, inFlight);
    } else if (parts.strip) {
      morphFold(parts.strip, buildFold(stats.covers, true));
    }
    syncDirRing(row, dirPath, stats.text);
    fillFolderLine(parts.meta, dirPath, stats);
    if (row.classList.contains('own')) markOwnFolder(row);
    /** @param {number} t */
    const fmtDate = (t) => (t > 0
      ? listDateFormat.format(t)
      : '—');
    const cells = /** @type {HTMLElement[]} */ ([...row.children]);
    cells[1].className = stats.pages ? 'roll pg' : 'none';
    cells[1].textContent = stats.pages ? countFormat.format(stats.pages) : '—';
    cells[2].className = stats.bytes ? 'roll' : 'none';
    cells[2].textContent = stats.bytes ? fmtBytes(stats.bytes) : '—';
    cells[3].className = stats.added > 0 ? 'roll' : 'none';
    cells[3].textContent = fmtDate(stats.added);
    cells[4].className = stats.lastOpened > 0 ? 'roll' : 'none';
    cells[4].textContent = fmtDate(stats.lastOpened);
  };

  /**
   * A subdirectory as a list row.
   * @param {string} dirPath
   */
  const buildFolderRow = (dirPath) => {
    const comfortable = viewMode === 'list';
    const row = document.createElement('div');
    row.className = comfortable ? 'scribe-library-row cf folder' : 'scribe-library-row folder';
    row.tabIndex = 0;
    row.dataset.relPath = `${dirPath}/`;
    row.dataset.key = `${dirPath}/`;
    row.dataset.dirTarget = dirPath;

    const nm = document.createElement('span');
    nm.className = 'nm';
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = dirPath.split('/').pop() || dirPath;
    title.title = dirPath;
    if (comfortable) {
      const slot = document.createElement('span');
      slot.className = 'fthumb';
      nm.appendChild(slot);
      const stack = document.createElement('span');
      stack.className = 'tt';
      stack.appendChild(title);
      const meta = document.createElement('span');
      meta.className = 'm2';
      stack.appendChild(meta);
      nm.appendChild(stack);
      itemParts.set(row, { strip: slot, meta });
    } else {
      const icon = document.createElement('span');
      icon.className = 'fi';
      icon.innerHTML = FOLDER_SVG;
      nm.append(icon, title);
      const cnt = document.createElement('span');
      cnt.className = 'cnt';
      nm.appendChild(cnt);
      itemParts.set(row, { meta: cnt });
    }
    row.appendChild(nm);
    for (let i = 0; i < 4; i++) row.appendChild(document.createElement('span'));
    updateFolderRow(row, dirPath);
    return row;
  };

  /**
   * A non-PDF file as an inert list row.
   * @param {string} relPath
   */
  const buildOtherRow = (relPath) => {
    const comfortable = viewMode === 'list';
    const name = relPath.split('/').pop() || relPath;
    const row = document.createElement('div');
    row.className = comfortable ? 'scribe-library-row cf other' : 'scribe-library-row other';
    row.tabIndex = 0;
    row.dataset.relPath = relPath;
    row.dataset.key = relPath;
    row.classList.toggle('selected', selectedPaths.has(relPath));
    row.title = 'Not a PDF — Scribe can’t open it';

    const badge = document.createElement('span');
    badge.className = 'scribe-library-badge';
    const dot = name.lastIndexOf('.');
    badge.textContent = dot > 0 ? name.slice(dot + 1).toUpperCase() : 'FILE';

    const nm = document.createElement('span');
    nm.className = 'nm';
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = name;
    if (comfortable) {
      const icon = document.createElement('span');
      icon.className = 'fthumb';
      icon.innerHTML = `<span class="fi">${FILE_SVG}</span>`;
      nm.appendChild(icon);
      const stack = document.createElement('span');
      stack.className = 'tt';
      stack.appendChild(title);
      const meta = document.createElement('span');
      meta.className = 'm2';
      meta.appendChild(badge);
      stack.appendChild(meta);
      nm.appendChild(stack);
    } else {
      nm.insertAdjacentHTML('beforeend', `<span class="fi">${FILE_SVG}</span>`);
      nm.appendChild(title);
    }
    row.appendChild(nm);
    for (let i = 0; i < 4; i++) row.appendChild(document.createElement('span'));
    if (!comfortable) {
      const statusCell = document.createElement('span');
      statusCell.appendChild(badge);
      row.appendChild(statusCell);
    }
    return row;
  };

  /**
   * One row of the list views, by kind.
   * A grouped document's row carries its group's key as well.
   * @typedef {['head', [string, string]] | ['group', ListGroup] | ['dir', string] | ['doc', [string, LibraryDocEntry], string?] | ['other', string] | ['vacated' | 'vacdoc', string]} ListItem
   */
  /**
   * The list views' items in display order, with their group headings.
   * @param {string[]} shownDirs
   * @param {Array<[string, LibraryDocEntry]>} shown
   * @param {string[]} shownOthers
   * @returns {ListItem[]}
   */
  const listItems = (shownDirs, shown, shownOthers) => {
    /** @type {ListItem[]} */
    const items = [];
    // Heading keys start with NUL, which no path can contain.
    if (shownDirs.length || vacatedHere()) items.push(['head', ['\u0000folders', foldersLabel(shownDirs)]]);
    for (const d of withVacated(shownDirs)) items.push(d === VACATED ? ['vacated', d] : ['dir', d]);
    if ((shownDirs.length || vacatedHere()) && shown.length) items.push(['head', ['\u0000docs', `Documents · ${shown.length}`]]);
    if (listGroups) {
      for (const g of listGroups) {
        items.push(['group', g]);
        if (!foldedGroups.has(g.key)) for (const pe of g.docs) items.push(['doc', pe, g.key]);
      }
    } else {
      for (const pe of withVacatedDoc(shown)) items.push(typeof pe === 'string' ? ['vacdoc', pe] : ['doc', pe]);
    }
    if (shownOthers.length) items.push(['head', ['\u0000others', 'Other files']]);
    for (const p of shownOthers) items.push(['other', p]);
    return items;
  };
  /** @param {ListItem} item */
  const listItemKey = (item) => {
    if (item[0] === 'head') return item[1][0];
    if (item[0] === 'group') return `\u0000group:${item[1].key}`;
    if (item[0] === 'vacated') return VACATED;
    if (item[0] === 'dir') return `${item[1]}/`;
    return item[0] === 'doc' ? groupedRowKey(item[1][0], item[2]) : item[1];
  };
  /** @param {ListItem} item */
  const buildListItem = (item) => {
    if (item[0] === 'head') {
      const heading = document.createElement('div');
      heading.className = 'scribe-library-lgroup';
      heading.dataset.key = item[1][0];
      heading.textContent = item[1][1];
      return heading;
    }
    if (item[0] === 'group') return buildGroupHeading(item[1], true);
    if (item[0] === 'vacated') return buildVacatedRow();
    if (item[0] === 'vacdoc') return buildVacatedDocRow();
    if (item[0] === 'dir') return buildFolderRow(item[1]);
    if (item[0] === 'other') return buildOtherRow(item[1]);
    const [, [relPath, entry], group] = /** @type {Extract<ListItem, ['doc', unknown, unknown?]>} */ (item);
    const row = buildRow(relPath, entry);
    if (group) row.dataset.key = groupedRowKey(relPath, group);
    return row;
  };
  /**
   * Reconciliation key for a document row, scoped to its group when grouped.
   * @param {string} relPath
   * @param {string} [group]
   */
  const groupedRowKey = (relPath, group) => (group ? `\u0000group:${group}\u0000${relPath}` : relPath);
  /**
   * Build a collapsible group heading.
   * @param {ListGroup} g
   * @param {boolean} list - A list row rather than a grid section label.
   */
  const buildGroupHeading = (g, list) => {
    const heading = document.createElement('div');
    heading.className = list ? 'scribe-library-lgroup group' : 'scribe-library-section-label group';
    heading.dataset.key = `\u0000group:${g.key}`;
    if (!list) heading.dataset.band = 'group-label';
    heading.setAttribute('role', 'button');
    heading.tabIndex = 0;
    heading.setAttribute('aria-expanded', String(!foldedGroups.has(g.key)));
    heading.innerHTML = slotIcon('chevron12');
    const text = document.createElement('span');
    text.className = 't';
    text.textContent = `${g.label} · ${g.docs.length}`;
    heading.appendChild(text);
    const toggle = () => {
      if (foldedGroups.has(g.key)) foldedGroups.delete(g.key);
      else foldedGroups.add(g.key);
      render();
      // CSS selector parsing replaces NUL with U+FFFD, so no [data-key] selector can match a \u0000-prefixed key.
      /** @type {HTMLElement[]} */ ([...body.querySelectorAll('.group')]).find((h) => h.dataset.key === heading.dataset.key)?.focus({ preventScroll: true });
    };
    heading.addEventListener('click', toggle);
    heading.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      toggle();
    });
    return heading;
  };

  // --- Folder operations --------------------------------------------------

  /**
   * Swap the folder's title text for a text field.
   * Enter or blur commits the new name, and Escape cancels.
   * A `fresh` folder was just created under a placeholder name, so cancelling removes it again while it is still empty.
   * @param {string} dirPath
   * @param {HTMLElement} hostElem - The folder's grid card or list row.
   * @param {boolean} [fresh]
   */
  const startFolderRename = async (dirPath, hostElem, fresh = false) => {
    if (readOnly || renameEditing || fsOpBusy || !store) return;
    // Asked when the editor opens, since a commit on blur may come without the user gesture a prompt needs.
    if (!(await store.ensureWritable())) {
      viewer._showToast(`Couldn't rename — editing ${store.root.name} wasn't allowed.`);
      return;
    }
    if (renameEditing || fsOpBusy || !hostElem.isConnected) return;
    const inGrid = hostElem.classList.contains('scribe-library-card');
    const target = inGrid
      ? [...(hostElem.querySelector('.body .title')?.childNodes ?? [])].find((n) => n.nodeType === Node.TEXT_NODE)
      : hostElem.querySelector('.nm .t');
    if (!target) return;
    renameEditing = true;
    // The folder must not take drops mid-edit.
    // Dropping the reconcile key forces the next render to rebuild this node, which now hosts the editor in place of its title.
    delete hostElem.dataset.dirTarget;
    delete hostElem.dataset.key;
    const oldName = dirPath.split('/').pop() || dirPath;
    // A grid title wraps, so its field is a textarea that breaks at the same points.
    const input = document.createElement(inGrid ? 'textarea' : 'input');
    input.className = 'scribe-library-rename';
    input.value = oldName;
    input.setAttribute('aria-label', 'Folder name');
    target.replaceWith(input);
    input.focus();
    input.select();
    // Focusing and selecting leave a long name scrolled to its end, but the title showed its start.
    input.scrollLeft = 0;
    input.scrollTop = 0;
    // Unlike an input, a textarea keeps pasted line breaks, which no folder name can hold.
    input.addEventListener('input', () => {
      if (!input.value.includes('\n')) return;
      const { selectionStart, selectionEnd } = input;
      input.value = input.value.replaceAll('\n', ' ');
      input.setSelectionRange(selectionStart, selectionEnd);
    });
    let done = false;
    /** @param {boolean} save @param {boolean} [viaEnter] */
    const finish = async (save, viaEnter = false) => {
      if (done) return;
      const name = input.value.trim();
      if (save && name && name !== oldName) {
        const problem = folderNameProblem(name);
        if (!problem) {
          done = true;
          input.disabled = true;
          renameEditing = false;
          if (!(await commitFolderRename(dirPath, name))) input.replaceWith(target);
          return;
        }
        viewer._showToast(`Couldn't rename “${oldName}” — ${problem}.`);
        if (viaEnter) {
          // The reader is mid-typing, so an invalid Enter keeps the editor open for a correction.
          input.select();
          return;
        }
      }
      done = true;
      renameEditing = false;
      // When search results are unchanged, render() reuses the cached row DOM, so restore target here.
      input.replaceWith(target);
      if (fresh && !save) {
        // The removal is non-recursive, so it refuses if anything landed inside while the editor was open.
        try {
          const cut = dirPath.lastIndexOf('/');
          const parent = await store?.dirAt(cut < 0 ? '' : dirPath.slice(0, cut));
          await parent?.removeEntry(dirPath.slice(cut + 1));
          if (manifest?.dirs) manifest.dirs = manifest.dirs.filter((d) => d !== dirPath);
          saveManifestSoon();
        } catch { /* The folder gained contents, so it stays under its placeholder name. */ }
      }
      render();
    };
    /** @type {HTMLElement} */ (input).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true, true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
      e.stopPropagation();
    });
    input.addEventListener('blur', () => finish(true));
    for (const type of ['click', 'dblclick', 'pointerdown']) input.addEventListener(type, (e) => e.stopPropagation());
    input.addEventListener('contextmenu', (e) => e.stopPropagation());
  };

  /**
   * Rename a subfolder in the document library.
   * @param {string} oldDirPath
   * @param {string} newName
   * @returns {Promise<boolean>} Whether the rename succeeded.
   */
  const commitFolderRename = async (oldDirPath, newName) => {
    if (!store || !manifest || fsOpBusy) {
      render();
      return false;
    }
    const openStore = store;
    const openManifest = manifest;
    const queue = ingest;
    fsOpBusy = true;
    // A drag armed by the same pointerdown that blurred the editor must die before the disk move it could race.
    drag.cancel();
    if (queue) queue.paused = true;
    const cut = oldDirPath.lastIndexOf('/');
    const newDirPath = cut < 0 ? newName : `${oldDirPath.slice(0, cut)}/${newName}`;
    const oldName = oldDirPath.slice(cut + 1);
    /** @type {Map<string, number>} */
    let mtimes;
    try {
      mtimes = await openStore.renameDir(oldDirPath, newDirPath);
    } catch (err) {
      viewer._showToast(`Couldn't rename “${oldName}” — ${err instanceof Error ? err.message : 'the folder could not be renamed'}.`);
      if (queue) {
        queue.paused = false;
        // The failure may have left a partial transfer, and a scan reconciles whatever state the disk is in.
        await queue.scan().catch(() => { });
      }
      fsOpBusy = false;
      render();
      queue?.start();
      return false;
    }
    const pairs = rekeyDirRecords(oldDirPath, newDirPath, mtimes);
    try {
      await openStore.writeManifest(openManifest);
    } catch {
      saveManifestSoon();
    }
    await moveDetails(pairs);
    if (queue) queue.paused = false;
    fsOpBusy = false;
    render();
    queue?.start();
    return true;
  };

  /**
   * Move the details of documents that moved inside the app to their new paths.
   * @param {Array<[string, string]>} pairs - Old path to new path.
   */
  const moveDetails = async (pairs) => {
    if (!store?.details || !pairs.length) return;
    try {
      await store.details.moveRecords(pairs);
    } catch (err) {
      viewer._showToast(`The document details did not follow the move — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the details file could not be written'}.`);
    }
  };

  /**
   * Re-key every path-shaped record under `oldDirPath` once the folder lives at `newDirPath` on disk.
   * @param {string} oldDirPath
   * @param {string} newDirPath
   * @param {Map<string, number>} mtimes - Timestamp of every transferred file, keyed by its new relative path.
   * @returns {Array<[string, string]>} Each document's old and new path.
   */
  const rekeyDirRecords = (oldDirPath, newDirPath, mtimes) => {
    /** @type {Array<[string, string]>} */
    const pairs = [];
    if (!manifest) return pairs;
    /** @param {string} p */
    const rekey = (p) => {
      if (p === oldDirPath) return newDirPath;
      return p.startsWith(`${oldDirPath}/`) ? newDirPath + p.slice(oldDirPath.length) : p;
    };
    /** @param {string} key */
    const rekeyKey = (key) => (key.endsWith('/') ? `${rekey(key.slice(0, -1))}/` : rekey(key));
    // No await may land inside this re-key, or the artifact sweep could observe an entry-less hash and delete its data files.
    for (const p of Object.keys(manifest.docs)) {
      const np = rekey(p);
      if (np === p) continue;
      pairs.push([p, np]);
      const entry = manifest.docs[p];
      delete manifest.docs[p];
      manifest.docs[np] = entry;
      // Update mtime for copied files so the next scan does not re-verify them.
      // Moved files keep their original mtime and are omitted from `mtimes`.
      entry.mtime = mtimes.get(np) ?? entry.mtime;
    }
    manifest.dirs = (manifest.dirs ?? []).map(rekey).sort();
    manifest.others = (manifest.others ?? []).map(rekey).sort();
    ingest?.renameDirPrefix(oldDirPath, newDirPath);
    const selected = [...selectedPaths];
    selectedPaths.clear();
    for (const p of selected) selectedPaths.add(rekeyKey(p));
    if (selAnchor) selAnchor = rekeyKey(selAnchor);
    for (const t of viewer._tabs) if (ownsTab(t) && t.libraryRelPath) t.libraryRelPath = rekey(t.libraryRelPath);
    currentDir = rekey(currentDir);
    for (const a of justAdded) a.relPath = rekey(a.relPath);
    for (const [dir, order] of [...coverOrder]) {
      if (rekey(dir) === dir) continue;
      coverOrder.delete(dir);
      coverOrder.set(rekey(dir), order);
    }
    if (undoInfo) {
      undoInfo.dir = rekey(undoInfo.dir);
      for (const m of undoInfo.moves) {
        m.from = rekey(m.from);
        m.to = rekey(m.to);
      }
      if (undoInfo.slot) undoInfo.slot.dir = rekey(undoInfo.slot.dir);
    }
    return pairs;
  };

  /**
   * The card or row for `key` in the bands a drag carries from.
   * @param {string} key
   */
  const bandElemOf = (key) => /** @type {?HTMLElement} */(body.querySelector(['folders-grid', 'main-grid', 'rows'].map((b) => `[data-band="${b}"] > [data-rel-path="${CSS.escape(key)}"]`).join(', ')));

  /**
   * Move the documents and folders behind `keys` into `destDir`.
   * @param {string[]} keys
   * @param {string} destDir
   * @returns {Promise<{moves: LibraryMove[], failed: string[]}>}
   */
  const moveItems = async (keys, destDir) => {
    /** @type {LibraryMove[]} */
    const moves = [];
    if (!store || !manifest || fsOpBusy) return { moves, failed: keys };
    const openStore = store;
    const openManifest = manifest;
    const queue = ingest;
    const label = keys.length === 1 ? `“${titleOf(keys[0].endsWith('/') ? keys[0].slice(0, -1) : keys[0])}”` : `${keys.length} items`;
    let writable = false;
    try {
      writable = await openStore.ensureWritable();
      if (!writable) viewer._showToast(`Couldn't move ${label} — editing ${openStore.root.name} wasn't allowed.`);
    } catch (err) {
      viewer._showToast(`Couldn't move ${label} — ${err instanceof Error ? err.message : 'the folder could not be edited'}.`);
    }
    if (!writable) return { moves, failed: keys };
    /** @type {string[]} */
    const failed = [];
    /** @type {Array<[string, string]>} */
    const pairs = [];
    fsOpBusy = true;
    if (queue) queue.paused = true;
    const arrivedAt = Date.now();
    let partial = false;
    for (const key of keys) {
      if (key.endsWith('/')) {
        const dirPath = key.slice(0, -1);
        // A vacated slot from the last move may still stand in the band, so the index counts real folders only.
        const slotIndex = (bands.find((band) => band.host.dataset.band === 'folders-grid' || band.host.dataset.band === 'rows')?.items ?? [])
          .map((item) => (Array.isArray(item) ? (item[0] === 'dir' ? item[1] : null) : (item === VACATED ? null : item))).filter((d) => d !== null).indexOf(dirPath);
        try {
          const moved = await openStore.moveDir(dirPath, destDir);
          pairs.push(...rekeyDirRecords(dirPath, moved.relPath, moved.mtimes));
          selectedPaths.delete(`${moved.relPath}/`);
          moves.push({
            kind: 'dir', from: dirPath, to: moved.relPath, index: slotIndex,
          });
        } catch (err) {
          partial = true;
          viewer._showToast(`Couldn't move “${titleOf(dirPath)}” — ${err instanceof Error ? err.message : 'the folder could not be moved'}.`);
          failed.push(key);
        }
        continue;
      }
      const entry = openManifest.docs[key];
      if (!entry) {
        failed.push(key);
        continue;
      }
      try {
        const moved = await openStore.moveFile(key, destDir);
        delete openManifest.docs[key];
        openManifest.docs[moved.relPath] = entry;
        queue?.rekeyPath(key, moved.relPath);
        pairs.push([key, moved.relPath]);
        entry.mtime = moved.mtime ?? entry.mtime;
        moves.push({
          kind: 'doc', from: key, to: moved.relPath, hash: entry.hash, arrivedBefore: entry.arrived ?? null,
        });
        entry.arrived = arrivedAt;
        selectedPaths.delete(key);
      } catch (err) {
        viewer._showToast(`Couldn't move “${titleOf(key)}” — ${err instanceof Error ? err.message : 'the file could not be moved'}.`);
        failed.push(key);
      }
    }
    if (moves.length) {
      try {
        await openStore.writeManifest(openManifest);
      } catch {
        saveManifestSoon();
      }
      await moveDetails(pairs);
    }
    if (queue) queue.paused = false;
    // A failed folder transfer may have left a partial tree, and a scan reconciles whatever state the disk is in.
    if (partial) await queue?.scan().catch(() => { });
    fsOpBusy = false;
    queue?.start();
    return { moves, failed };
  };

  /**
   * The documents and folders a menu action on `key` applies to.
   * @param {string} key
   */
  const moveSetFor = (key) => {
    if (!(selectedPaths.has(key) && selectedPaths.size >= 2)) return [key];
    const chosen = bands.filter((band) => ['folders-grid', 'main-grid', 'rows'].includes(band.host.dataset.band ?? ''))
      .flatMap((band) => band.items.map(band.pathOf))
      .filter((p) => p && selectedPaths.has(p) && (p.endsWith('/') || !!manifest?.docs[p]));
    return chosen.includes(key) ? chosen : [key];
  };

  /** @type {?HTMLElement} */
  let movePicker = null;
  const closeMovePicker = () => {
    movePicker?.remove();
    movePicker = null;
  };

  /**
   * @param {string[]} keys
   * @param {string} destDir
   */
  const commitMovePicker = async (keys, destDir) => {
    const fromDir = currentDir;
    const elems = keys.map(bandElemOf).filter((e) => !!e);
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await Promise.all(elems.map((e) => e.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.9)' }], { duration: 140, easing: 'ease', fill: 'forwards' }).finished));
    }
    const { moves, failed } = await moveItems(keys, destDir);
    for (const key of failed) for (const a of bandElemOf(key)?.getAnimations() ?? []) a.cancel();
    if (!moves.length) return;
    finishLanding(destDir, moves, fromDir);
    drag.renderWithSlide();
  };

  /**
   * Open the Move to... picker beside `anchorElem`.
   * @param {string[]} keys
   * @param {HTMLElement} anchorElem
   */
  const openMovePicker = (keys, anchorElem) => {
    closeMovePicker();
    if (!store || !manifest || readOnly || renameEditing) return;
    const fromDir = currentDir;
    const rootName = store.root.name;
    const dirKeys = keys.filter((k) => k.endsWith('/')).map((k) => k.slice(0, -1));
    const panel = document.createElement('div');
    panel.className = 'scribe-library-picker';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Move to');
    const head = document.createElement('div');
    head.className = 'pk-head';
    const title = document.createElement('span');
    title.className = 'pk-title';
    title.textContent = keys.length === 1 ? `Move “${titleOf(keys[0].endsWith('/') ? keys[0].slice(0, -1) : keys[0])}” to` : `Move ${keys.length} items to`;
    head.appendChild(title);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pk-x';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => closeMovePicker());
    head.appendChild(close);
    panel.appendChild(head);
    const field = document.createElement('div');
    field.className = 'scribe-library-field';
    field.innerHTML = FIELD_SEARCH_SVG;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'scribe-library-search';
    input.placeholder = 'Filter folders';
    input.setAttribute('aria-label', 'Filter folders');
    field.appendChild(input);
    panel.appendChild(field);
    const tree = document.createElement('div');
    tree.className = 'pk-tree';
    tree.setAttribute('role', 'listbox');
    /** @type {Map<string, string[]>} */
    const children = new Map();
    for (const dir of manifest.dirs ?? []) {
      const cut = dir.lastIndexOf('/');
      const parent = cut < 0 ? '' : dir.slice(0, cut);
      children.set(parent, [...(children.get(parent) ?? []), dir]);
    }
    /** @type {HTMLElement[]} */
    const rows = [];
    /** @type {?HTMLElement} */
    let current = null;
    /** @param {?HTMLElement} row */
    const select = (row) => {
      for (const r of rows) r.classList.toggle('on', r === row);
      current = row;
      move.disabled = !row;
      row?.scrollIntoView({ block: 'nearest' });
    };
    const choices = () => rows.filter((r) => !r.hidden && !r.classList.contains('off'));
    const commit = () => {
      if (!current) return;
      const destDir = current.dataset.dir ?? '';
      closeMovePicker();
      commitMovePicker(keys, destDir);
    };
    /** @param {string} dir @param {number} level */
    const addRows = (dir, level) => {
      const row = document.createElement('div');
      row.className = 'pk-row';
      row.style.setProperty('--lvl', String(level));
      row.dataset.dir = dir;
      row.setAttribute('role', 'option');
      const glyph = document.createElement('span');
      glyph.className = 'fi';
      glyph.innerHTML = FOLDER_SVG;
      row.appendChild(glyph);
      const name = document.createElement('span');
      name.className = 'n';
      name.textContent = dir ? titleOf(dir) : rootName;
      row.appendChild(name);
      const why = dir === fromDir ? 'current' : dirKeys.includes(dir) ? 'this folder' : dirKeys.some((d) => dir.startsWith(`${d}/`)) ? 'inside it' : '';
      if (why) {
        row.classList.add('off');
        row.setAttribute('aria-disabled', 'true');
        const m = document.createElement('span');
        m.className = 'm';
        m.textContent = why;
        row.appendChild(m);
      } else {
        row.addEventListener('click', () => select(row));
        row.addEventListener('dblclick', () => commit());
      }
      tree.appendChild(row);
      rows.push(row);
      for (const child of [...(children.get(dir) ?? [])].sort((a, b) => titleOf(a).localeCompare(titleOf(b), undefined, { numeric: true }))) addRows(child, level + 1);
    };
    const foot = document.createElement('div');
    foot.className = 'pk-foot';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'scribe-library-btn';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => closeMovePicker());
    const move = document.createElement('button');
    move.type = 'button';
    move.className = 'scribe-library-btn primary';
    move.textContent = 'Move';
    move.disabled = true;
    move.addEventListener('click', commit);
    foot.append(cancel, move);
    addRows('', 0);
    panel.appendChild(tree);
    panel.appendChild(foot);
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      for (const r of rows) r.hidden = !!q && !(r.querySelector('.n')?.textContent ?? '').toLowerCase().includes(q);
      if (current?.hidden) select(choices()[0] ?? null);
    });
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMovePicker();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const v = choices();
        if (!v.length) return;
        const i = current ? v.indexOf(current) : -1;
        if (i < 0) select(e.key === 'ArrowDown' ? v[0] : v[v.length - 1]);
        else select(v[(i + (e.key === 'ArrowDown' ? 1 : v.length - 1)) % v.length]);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      }
      // Without this, Ctrl+A in the filter selects every card.
      e.stopPropagation();
    });
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (e.target instanceof Element && e.target.closest('button'))) return;
      e.preventDefault();
      head.classList.add('dragging');
      const dx = e.clientX - panel.offsetLeft;
      const dy = e.clientY - panel.offsetTop;
      /** @param {PointerEvent} ev */
      const onMove = (ev) => {
        panel.style.left = `${ev.clientX - dx}px`;
        panel.style.top = `${ev.clientY - dy}px`;
      };
      const onUp = () => {
        head.classList.remove('dragging');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    for (const type of ['pointerdown', 'click', 'dblclick', 'contextmenu']) panel.addEventListener(type, (e) => e.stopPropagation());
    surface.appendChild(panel);
    movePicker = panel;
    const hostRect = surface.getBoundingClientRect();
    const a = anchorElem.getBoundingClientRect();
    let left = a.right - hostRect.left + 8;
    if (left + panel.offsetWidth > hostRect.width - 8) left = a.left - hostRect.left - panel.offsetWidth - 8;
    if (left < 8) left = Math.max(8, hostRect.width - panel.offsetWidth - 8);
    const top = Math.max(8, Math.min(a.top - hostRect.top, hostRect.height - panel.offsetHeight - 8));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    input.focus();
  };

  /** Create a placeholder-named folder in the browsed directory and drop its card straight into rename. */
  const createNewFolder = async () => {
    if (readOnly || !store || !manifest || fsOpBusy || renameEditing) return;
    if (!(await store.ensureWritable())) {
      viewer._showToast(`Couldn't create a folder — editing ${store.root.name} wasn't allowed.`);
      return;
    }
    if (filterText) clearSearch({ render: false });
    fsOpBusy = true;
    let relPath = '';
    try {
      relPath = await store.createDir('New folder', currentDir);
    } catch (err) {
      viewer._showToast(`Couldn't create a folder — ${err instanceof Error ? err.message : 'the folder could not be created'}.`);
      return;
    } finally {
      fsOpBusy = false;
    }
    // The card only mounts for listed dirs, so the manifest learns the path before the render below.
    manifest.dirs = [...(manifest.dirs ?? []), relPath].sort();
    saveManifestSoon();
    render();
    const host = /** @type {?HTMLElement} */ (body.querySelector(`[data-rel-path="${CSS.escape(`${relPath}/`)}"]`));
    if (!host) return;
    host.scrollIntoView({ block: 'nearest' });
    startFolderRename(relPath, host, true);
  };

  /**
   * Open the blank-area context menu for creating a subfolder or PDF.
   * @param {number} clientX
   * @param {number} clientY
   */
  const openSurfaceMenu = (clientX, clientY) => {
    closeCardMenu();
    menuElem.replaceChildren();
    for (const [label, source] of /** @type {Array<[string, HTMLElement]>} */ ([['New folder', newFolderItem], ['New PDF', newPdfItem], ['New PDF from files…', newPdfFromFilesItem]])) {
      if (source === newPdfItem && viewer._phoneUi) continue;
      const item = document.createElement('div');
      item.className = 'scribe-thumb-menu-item';
      item.textContent = label;
      item.addEventListener('click', () => {
        closeCardMenu();
        source.click();
      });
      menuElem.appendChild(item);
    }
    menuElem.style.display = '';
    const hostRect = surface.getBoundingClientRect();
    const left = Math.min(clientX - hostRect.left, hostRect.width - menuElem.offsetWidth - 4);
    const top = Math.min(clientY - hostRect.top, hostRect.height - menuElem.offsetHeight - 4);
    menuElem.style.left = `${Math.max(4, left)}px`;
    menuElem.style.top = `${Math.max(4, top)}px`;
    setTimeout(() => document.addEventListener('pointerdown', onMenuOutside), 0);
    document.addEventListener('keydown', onMenuKey, true);
  };

  // Blank-area right-click is the thumbnail view's create gesture.
  // The list views use the New menu instead.
  body.addEventListener('contextmenu', (e) => {
    if (/** @type {Element} */ (e.target).closest('.scribe-library-backlog')) {
      if (backlogSelectedAtPress) return;
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      return;
    }
    if (storageOpen) {
      // The browser's menu stays available only for copying selected text.
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) e.preventDefault();
      return;
    }
    if (viewMode !== 'grid' || searching()) return;
    if (readOnly || !store || !manifest || fsOpBusy || renameEditing) return;
    if (drag.active() || drag.touchDragRecent()) return;
    if (/** @type {Element} */ (e.target).closest('.scribe-library-card, .scribe-library-row, .scribe-thumb-menu, button, input')) return;
    e.preventDefault();
    openSurfaceMenu(e.clientX, e.clientY);
  });

  /**
   * The list views: a sortable column header, folder rows, one row per document, then any inert non-PDF rows.
   * @param {string[]} shownDirs
   * @param {Array<[string, import('./libraryStore.js').LibraryDocEntry]>} shown
   * @param {string[]} shownOthers
   * @returns {HTMLElement} The element hosting the rows, for the caller's empty-state notes.
   */
  const renderList = (shownDirs, shown, shownOthers) => {
    body.classList.add('list-mode');
    const comfortable = viewMode === 'list';
    const host = document.createElement('div');
    host.className = 'scribe-library-rlist';
    body.appendChild(host);
    const head = document.createElement('div');
    head.className = comfortable ? 'scribe-library-lhead cols-cf' : 'scribe-library-lhead';
    const rows = document.createElement('div');
    rows.dataset.band = 'rows';
    const cols = LIST_COLUMNS[viewMode];
    const mins = cols.map((c, j) => {
      if (j !== 0 || form !== 'column') return c.min;
      return comfortable ? COLUMN_LIST_NAME_MIN : COLUMN_COMPACT_NAME_MIN;
    });
    // Measure the scrolling host, never the header, which reports its own overflow once it carries wide tracks.
    // The 8 is the rows' left padding.
    const availCols = () => host.clientWidth - 8;
    /** @type {?number[]} Content widths per column. */
    let colFits = null;
    /** @type {Set<number>} */
    let colHidden = new Set();
    /** @type {WeakSet<Element>} Mounted rows already measured and snug-marked for the current column widths. */
    let colRows = new WeakSet();
    /**
     * Mark each title that overruns its box by a hair, so that it is shown whole.
     * @param {Iterable<Element>} among
     */
    const markSnug = (among) => {
      // The integer scrollWidth can round away a sub-pixel overflow, which still gets an ellipsis.
      const range = document.createRange();
      for (const row of among) {
        colRows.add(row);
        const t = row.querySelector('.nm .t');
        if (!t) continue;
        range.selectNodeContents(t);
        const over = range.getBoundingClientRect().width - t.getBoundingClientRect().width;
        t.classList.toggle('snug', over > 0 && over <= SNUG_OVERFLOW_PX);
      }
    };
    /**
     * Apply column track widths and divider visibility to the list DOM.
     * @param {number[]} eff
     */
    const applyCols = (eff) => {
      host.style.setProperty('--scribe-library-cols', eff.filter((n, j) => !colHidden.has(j)).map((n) => `${n}px`).join(' '));
      let last = 0;
      for (let j = 1; j < cols.length; j++) {
        host.classList.toggle(`scribe-library-cols-drop-${j}`, colHidden.has(j));
        if (!colHidden.has(j)) last = j;
      }
      [...head.children].forEach((cell, j) => {
        const handle = /** @type {?HTMLElement} */ (cell.querySelector('.scribe-library-hres'));
        if (!handle) return;
        handle.hidden = j === last;
        handle.setAttribute('aria-valuemin', String(mins[j]));
        handle.setAttribute('aria-valuenow', String(eff[j]));
      });
      colRows = new WeakSet();
      markSnug(rows.querySelectorAll(':scope > .scribe-library-row'));
    };
    // Each row is its own grid, so every mounted row has to be measured.
    const measureFits = () => {
      // A cell left hidden by the previous pass measures zero, so every column has to be on screen before reading.
      colHidden = new Set();
      for (let j = 1; j < cols.length; j++) host.classList.remove(`scribe-library-cols-drop-${j}`);
      host.style.setProperty('--scribe-library-cols', cols.map(() => 'max-content').join(' '));
      const fit = cols.map(() => 0);
      // Reserve room for a sort arrow on unsorted sortable headers so moving the arrow does not shift column widths.
      const probe = document.createElement('span');
      probe.className = 'ar';
      probe.textContent = '▲';
      head.children[0].appendChild(probe);
      const arrowW = probe.getBoundingClientRect().width + 4;
      probe.remove();
      [...head.children].forEach((cell, j) => {
        fit[j] = cell.getBoundingClientRect().width + (cell.hasAttribute('data-sort-key') && !cell.querySelector('.ar') ? arrowW : 0);
        mins[j] = Math.max(mins[j], Math.ceil(fit[j]));
      });
      for (const row of rows.querySelectorAll(':scope > .scribe-library-row')) {
        [...row.children].forEach((cell, j) => {
          fit[j] = Math.max(fit[j], cell.getBoundingClientRect().width);
        });
      }
      return fit.map(Math.ceil);
    };
    /**
     * Fit the list columns to the available width.
     * @param {number} avail
     * @param {{i: number, w: number}} [pin] - Column index and target width to pin.
     * @returns {number} Clamped width for `pin`, or 0 when unpinned.
     */
    const fitCols = (avail, pin) => {
      if (avail <= 0) {
        host.style.removeProperty('--scribe-library-cols');
        return 0;
      }
      const fits = colFits ?? measureFits();
      colFits = fits;
      const chosen = colChosen[colKey()];
      colHidden = new Set(colUserHidden[viewMode]);
      // Hiding for width goes by the minimums, not the fits, so the visible set does not change as rows mount and their fits grow.
      let room = avail;
      for (let j = 1; j < cols.length; j++) if (!colHidden.has(j)) room -= mins[j];
      for (const j of COL_DROP_ORDER[form === 'column' ? 'column' : 'full'][viewMode]) {
        if (room >= mins[0]) break;
        if (colHidden.has(j)) continue;
        colHidden.add(j);
        room += mins[j];
      }
      const want = cols.map((c, j) => (chosen[j] === undefined ? Math.max(mins[j], fits[j]) : Math.max(mins[j], chosen[j])));
      let natural = avail;
      for (let j = 1; j < cols.length; j++) if (!colHidden.has(j)) natural -= want[j];
      natural = Math.max(mins[0], natural);
      if (chosen[0] === undefined) want[0] = natural;
      else {
        // Shrink a user-sized Name when the container narrows so settle(0) does not squeeze the other columns first.
        const lost = Math.max(0, (chosen.room ?? avail) - avail);
        want[0] = Math.max(Math.min(want[0], natural), want[0] - lost, mins[0]);
      }
      const eff = want.map((n, j) => (colHidden.has(j) ? 0 : n));
      let last = 0;
      for (let j = 1; j < cols.length; j++) if (!colHidden.has(j)) last = j;
      /**
       * Fit `eff` so the visible tracks sum to `avail`.
       * @param {number} from - Column index after which columns may be squeezed before `Name` absorbs any remaining shortfall.
       */
      const settle = (from) => {
        let diff = avail - eff.reduce((sum, n) => sum + n, 0);
        for (let j = cols.length - 1; j > from && diff < 0; j--) {
          if (colHidden.has(j)) continue;
          const give = Math.min(-diff, eff[j] - mins[j]);
          eff[j] -= give;
          diff += give;
        }
        eff[diff < 0 ? 0 : last] += diff;
      };
      settle(0);
      if (!pin) {
        applyCols(eff);
        return 0;
      }
      // The columns left of the divider keep their on-screen widths, which a squeezed table holds below what they asked for.
      let cap = avail;
      for (let j = 0; j < cols.length; j++) if (j !== pin.i && !colHidden.has(j)) cap -= j < pin.i ? eff[j] : mins[j];
      const w = Math.max(mins[pin.i], Math.min(Math.round(pin.w), cap));
      eff[pin.i] = w;
      for (let j = pin.i + 1; j < cols.length; j++) eff[j] = colHidden.has(j) ? 0 : want[j];
      settle(pin.i);
      applyCols(eff);
      return w;
    };
    /**
     * Record a column's width and lay the columns out again.
     * @param {number} i
     * @param {number} w
     */
    const releaseCol = (i, w) => {
      const chosen = colChosen[colKey()];
      chosen[i] = w;
      if (i === 0) chosen.room = availCols();
      saveCols();
      fitCols(availCols());
    };
    const headCols = [['name', 'Name'], ['pages', 'Pages'], ['size', 'Size'], ['added', 'Added'], ['opened', 'Last opened']];
    if (!comfortable) headCols.push([null, 'Status']);
    headCols.forEach(([key, label], i) => {
      const cell = document.createElement('span');
      const lbl = document.createElement('span');
      lbl.className = 'lbl';
      lbl.textContent = label;
      cell.appendChild(lbl);
      if (key) {
        cell.tabIndex = 0;
        cell.setAttribute('role', 'button');
        cell.dataset.sortKey = key;
        if (sortMode === key) {
          const ar = document.createElement('span');
          ar.className = 'ar';
          ar.textContent = sortDir === -1 ? '▼' : '▲';
          cell.className = 'on';
          cell.appendChild(ar);
        }
      }

      const handle = document.createElement('span');
      handle.className = 'scribe-library-hres';
      handle.tabIndex = 0;
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-orientation', 'vertical');
      handle.setAttribute('aria-label', `Resize the ${label} column`);
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const startX = e.clientX;
        const startW = cell.getBoundingClientRect().width;
        const avail = availCols();
        let pinW = 0;
        let moved = false;
        colDragActive = true;
        handle.classList.add('drag');
        host.classList.add('scribe-library-cols-drag');
        const onMove = (ev) => {
          colSuppressClickUntil = Date.now() + 350;
          moved = true;
          pinW = fitCols(avail, { i, w: startW + ev.clientX - startX });
        };
        const onUp = () => {
          colDragActive = false;
          handle.classList.remove('drag');
          host.classList.remove('scribe-library-cols-drag');
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          if (moved) releaseCol(i, pinW);
          if (colRenderPending) {
            colRenderPending = false;
            render();
          }
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
      handle.addEventListener('dblclick', () => {
        // Scrolling mounts new rows without updating colFits[0], so colFits can be stale here.
        const fits = measureFits();
        colFits = fits;
        releaseCol(i, fitCols(availCols(), { i, w: fits[i] }));
      });
      handle.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const w = cell.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 4 : 16);
        releaseCol(i, fitCols(availCols(), { i, w }));
      });
      cell.appendChild(handle);
      head.appendChild(cell);
    });
    const onHeaderActivate = (e) => {
      if (!(e.target instanceof Element) || e.target.closest('.scribe-library-hres')) return;
      // A divider drag that starts and ends inside one cell still fires a click on it.
      if (Date.now() < colSuppressClickUntil) return;
      const cell = e.target.closest('[data-sort-key]');
      if (!(cell instanceof HTMLElement)) return;
      const key = cell.dataset.sortKey ?? 'name';
      if (sortMode === key) sortDir = -sortDir;
      else {
        sortMode = key;
        sortDir = SORT_DEFAULT_DIR[key];
      }
      syncSortUI();
      render();
    };
    head.addEventListener('click', onHeaderActivate);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') onHeaderActivate(e);
      else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        const control = e.target instanceof HTMLElement && e.target.tabIndex >= 0 ? e.target : head;
        const r = control.getBoundingClientRect();
        colsMenuPoint = { x: r.left, y: r.bottom };
        colsDropdown.open(control, 'first');
      }
    });
    head.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      colsMenuPoint = { x: e.clientX, y: e.clientY };
      const control = e.target instanceof HTMLElement ? e.target.closest('[tabindex="0"]') : null;
      colsDropdown.open(control instanceof HTMLElement ? control : head);
    });
    host.appendChild(head);
    addBand(rows, listItems(shownDirs, shown, shownOthers), listItemKey, (item) => {
      if (item[0] === 'dir') return `${item[1]}/`;
      if (item[0] === 'doc') return item[1][0];
      return item[0] === 'other' ? item[1] : '';
    }, buildListItem, (node, item) => {
      if (item[0] === 'head') node.textContent = item[1][1];
      else if (item[0] === 'group') /** @type {HTMLElement} */ (node.querySelector('.t')).textContent = `${item[1].label} · ${item[1].docs.length}`;
      else if (item[0] === 'dir') {
        node.classList.toggle('drop', landings.has(item[1]));
        updateFolderRow(node, item[1]);
      } else if (item[0] === 'doc') updateRow(node, item[1][0], manifest?.docs[item[1][0]] ?? item[1][1]);
    }, (item) => item[0] === 'head' || item[0] === 'group');
    host.appendChild(rows);
    host.addEventListener('scroll', placeBandsSoon, { passive: true });
    // Mount visible rows now so fitCols has rows to measure before render() finishes.
    placeBands();
    fitCols(availCols());
    listColsRefit = () => {
      // An in-place row sync can change a column's content under the retained header, so the cached fits go stale.
      colFits = null;
      fitCols(availCols());
    };
    listRowsDrawn = () => {
      const fresh = [...rows.querySelectorAll(':scope > .scribe-library-row')].filter((row) => !colRows.has(row));
      if (!fresh.length) return;
      let grew = false;
      if (colFits && !colDragActive) {
        for (const row of fresh) {
          for (let j = 1; j < cols.length; j++) {
            const cell = row.children[j];
            if (!cell || colHidden.has(j) || cell.scrollWidth <= cell.clientWidth || cell.scrollWidth <= colFits[j]) continue;
            // One more pixel covers the fraction scrollWidth rounds away.
            colFits[j] = cell.scrollWidth + 1;
            grew = true;
          }
        }
      }
      if (grew) fitCols(availCols());
      else markSnug(fresh);
    };
    // The sash and the window resize without a render, so width changes reach the columns through this observer.
    colsObserver?.disconnect();
    colsObserver = new ResizeObserver(() => {
      if (colDragActive) return;
      // Painting inside the observer callback re-triggers it in the same delivery, which the browser reports as a resize-loop error.
      cancelAnimationFrame(colProjectRaf);
      colProjectRaf = requestAnimationFrame(() => {
        if (!colDragActive) fitCols(availCols());
      });
    });
    colsObserver.observe(host);
    return host;
  };

  // --- Opening documents --------------------------------------------------

  /**
   * Route every document mutation through a dirty mark so checkpoint saves know the document's owner has edits.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {{libraryDirty?: boolean, libraryRecognized?: boolean}} target
   */
  const wrapMutators = (doc, target) => {
    const d = /** @type {any} */ (doc);
    // Update before the early return because pooled documents reopen in a new tab.
    d._libraryDirtyTarget = target;
    if (d._libraryMutatorsWrapped) return;
    d._libraryMutatorsWrapped = true;
    for (const name of MUTATOR_METHODS) {
      const orig = d[name];
      if (typeof orig !== 'function') continue;
      d[name] = function markDirtyWrap(...args) {
        // Never cleared, because from its first edit on the document's pages no longer match the stored page rasters.
        d._libraryEdited = true;
        const owner = d._libraryDirtyTarget;
        if (owner) {
          owner.libraryDirty = true;
          if (owner.preview) {
            owner.preview = false;
            viewer._renderTabs();
          }
        }
        return orig.apply(this, args);
      };
    }
  };

  /**
   * Update a tab's notice for inserted pages whose origin PDFs are missing from the store.
   * @param {ViewerTab} tab
   */
  const noteMissingOrigins = async (tab) => {
    const s = store;
    const { doc } = tab;
    if (!s || !tab.libraryHash) return;
    const lead = 'Inserted pages missing';
    let blank = 0;
    for (const [id, origin] of doc._savedOrigins) {
      if (await s.hasOrigin(tab.libraryHash, origin.key)) continue;
      blank += doc.pageMetrics.filter((pm) => pm.sourceId === id).length;
    }
    if (tab.doc !== doc) return;
    if (blank) {
      tab.notice = {
        kind: 'danger',
        lead,
        text: `The saved copy of ${blank === 1 ? 'a page' : `${blank} pages`} inserted from another file is gone, so ${blank === 1 ? 'that page is' : 'those pages are'} blank.`,
      };
    } else if (tab.notice?.lead === lead) {
      tab.notice = null;
    } else {
      return;
    }
    viewer._syncTabNotice();
  };

  /**
   * The documents with an open in flight, by hash or path, each with the promise of its open.
   * A click storm during a slow load cannot stack duplicate imports.
   * @type {Map<string, Promise<void>>}
   */
  const openingDocs = new Map();

  /**
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   * @param {{pageN?: number, query?: string, near?: import('./libraryDocLoads.js').NearMatches, background?: boolean, group?: 0|1, preview?: boolean, program?: boolean,
   *   move?: boolean, view?: ?import('../basic-viewer/pdf-viewer.js').TabView, openAddress?: string}} [target]
   *   `background` opens the tab without activating it.
   *   `view` is the view a newly created tab restores when it is first shown.
   *   `move` brings a document already open into `group`, as a drop does.
   *   `query` and `near`, the clicked row's search and its near matches, mark the hit's words on the opened page while the find bar stays closed.
   *   `group` is the editor group the document opens in, the lane by default.
   *   `preview` marks the tab as the one the next preview replaces.
   *   `program` leaves the active group as it is.
   */
  const openEntry = async (relPath, entry, target = {}) => {
    if (!store || !manifest) return;
    const openKey = entry.hash || relPath;
    const inFlight = openingDocs.get(openKey);
    if (inFlight) {
      await inFlight;
      await openEntry(relPath, entry, target);
      return;
    }
    /** @type {() => void} */
    let settle = () => { };
    openingDocs.set(openKey, new Promise((resolve) => { settle = () => resolve(); }));
    /**
     * Paint the query's matches on the opened document and land on the first match of the hit's page.
     * @param {?import('../viewer.js').ScribeViewer} shownViewer - The viewer showing the document, in either group.
     */
    const markHits = async (shownViewer) => {
      if (!target.query || !shownViewer || !shownViewer.doc || !shownViewer.doc.pageMetrics.length) return;
      const { doc } = shownViewer;
      await doc.textReady;
      if (shownViewer.doc !== doc) return;
      if (!(await findText(shownViewer, target.query))) return;
      const { matchList } = shownViewer._searchState;
      const onPage = target.pageN != null ? matchList.findIndex((m) => m.pageN === target.pageN) : -1;
      if (onPage >= 0) await goToMatch(shownViewer, onPage);
    };
    try {
      if (entry.portfolio) {
        // The file is read plain, with no sidecar and no seed.
        entry.lastOpened = Date.now();
        saveManifestSoon();
        /** @type {File} */
        let pdfFile;
        try {
          pdfFile = await store.readFile(relPath);
        } catch {
          entry.status = 'missing';
          if (ingest) ingest.missing = null;
          saveManifestSoon();
          render();
          viewer._showToast(`Couldn't open “${titleOf(relPath)}” — the file is no longer at ${relPath}.`);
          return;
        }
        /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
        let doc;
        loads.beginUserLoad();
        try {
          doc = await scribeLib.openDocument([pdfFile], { deferText: true });
        } catch (err) {
          viewer._showToast(`Couldn't open “${titleOf(relPath)}” — ${failureCause(err)}.`);
          return;
        } finally {
          loads.endUserLoad();
        }
        await viewer._openPortfolio(doc, titleOf(relPath), { libraryHash: entry.hash, libraryRelPath: relPath, libraryOwner: instanceId });
        return;
      }
      if (entry.hash && target.query) loads.handOver(entry.hash, target.query, target.near ?? []);
      // A tab opened while the entry's ingest waited carries the hash of its bytes, which can differ from the entry's, so the path is matched too.
      const openIdx = viewer._tabs.findIndex((t) => ownsTab(t) && (t.libraryRelPath === relPath || (!!entry.hash && t.libraryHash === entry.hash)));
      if (openIdx >= 0) {
        entry.lastOpened = Date.now();
        saveManifestSoon();
        const openTab = viewer._tabs[openIdx];
        // Keep tabs with a suspended mode in the lane, since moving a tab to the right pane ends its mode.
        const toRight = target.group === 1 && (openTab.group || 0) === 0 && !openTab.mode && !viewer._viewerShowing(openTab.doc);
        const wantGroup = (target.move && target.group != null) || toRight ? target.group : (openTab.group || 0);
        const onScreen = (openTab.group || 0) === wantGroup && !!viewer._viewerShowing(openTab.doc);
        if ((openTab.group || 0) !== wantGroup) await viewer._moveTabToGroup(openTab, wantGroup, Infinity, { program: !!target.program });
        // An open turns a preview tab into a kept one, and a preview never turns a kept tab back.
        if (openTab.preview && !target.preview) openTab.preview = false;
        await viewer._activateTab(viewer._tabs.indexOf(openTab));
        if (!target.program) viewer._setActiveGroup(openTab.group || 0);
        const shown = viewer._viewerShowing(openTab.doc) ?? viewer.scribe;
        if (target.pageN != null && (!onScreen || shown.state.cp.n !== target.pageN)) await shown.displayPage(target.pageN, true, false);
        await markHits(shown);
        return;
      }
      // The copy a recognition run holds counts as the live copy, so opening mid-run shows its text arriving rather than a second copy.
      const pooled = entry.hash ? (ingest?.adoptRecognizing(entry.hash) ?? sessions.takeLive(entry.hash)) : null;
      if (pooled) {
        entry.lastOpened = Date.now();
        saveManifestSoon();
        const tab = await viewer._openDocAsTab(pooled, titleOf(relPath), {
          libraryOwner: instanceId,
          libraryHash: entry.hash,
          libraryRelPath: relPath,
          lastPage: target.pageN ?? 0,
          activate: !target.background,
          group: target.group ?? 0,
          preview: !!target.preview,
          program: !!target.program,
          lastView: target.view ?? null,
          openAddress: target.openAddress ?? null,
        });
        wrapMutators(pooled, tab);
        noteMissingOrigins(tab).catch(() => {});
        /** @type {{findMatches?: ?ReturnType<typeof loads.findThroughIndex>}} */ (/** @type {unknown} */ (pooled)).findMatches = loads.findThroughIndex(entry.hash, pooled);
        loads.persistRasterWindow(relPath, entry, target.pageN ?? 0);
        if (!target.background) await markHits(viewer._viewerShowing(pooled));
        return;
      }
      if (entry.hash && entry.pageDims && await store.recordsBlob(entry.hash)) {
        entry.lastOpened = Date.now();
        saveManifestSoon();
        /** @type {Awaited<ReturnType<typeof loads.makeSeed>>} */
        let seed;
        try {
          seed = await loads.makeSeed(relPath, entry, target.pageN ?? 0);
        } catch (err) {
          if (err instanceof Error && err.name === 'PdfPasswordError') {
            // Older manifests can still mark a password-protected PDF as indexed, and ingest skips unchanged files.
            Object.assign(entry, { status: 'error', error: err.message, errorKind: 'parse' });
            saveManifestSoon();
            render();
          }
          viewer._showToast(`Couldn't open “${titleOf(relPath)}” — ${failureCause(err)}.`);
          return;
        }
        if (seed.doc.attachments.collection) {
          // An entry indexed before ingest recorded portfolios lacks the flag, so it is backfilled here.
          entry.portfolio = true;
          saveManifestSoon();
          await viewer._openPortfolio(seed.doc, titleOf(relPath), { libraryHash: entry.hash, libraryRelPath: relPath, libraryOwner: instanceId });
          return;
        }
        const tab = await viewer.openProvisional(seed, {
          activate: !target.background,
          group: target.group ?? 0,
          preview: !!target.preview,
          program: !!target.program,
          lastView: target.view ?? null,
          openAddress: target.openAddress ?? null,
          libraryOwner: instanceId,
          libraryHash: entry.hash,
          libraryRelPath: relPath,
        });
        wrapMutators(tab.doc, tab);
        sessions.lendTab(entry.hash, tab.doc);
        noteMissingOrigins(tab).catch(() => {});
        if (!target.background && target.query) await markHits(viewer._viewerShowing(tab.doc));
        return;
      }
      /** @type {File} */
      let pdfFile;
      try {
        pdfFile = await store.readFile(relPath);
      } catch {
        entry.status = 'missing';
        if (ingest) ingest.missing = null;
        saveManifestSoon();
        render();
        viewer._showToast(`Couldn't open “${titleOf(relPath)}” — the file is no longer at ${relPath}.`);
        return;
      }
      // The entry's hash can be unknown or stale here, before or during an ingest, so the open hashes the bytes itself.
      // The entry learns a hash only when it had none, so an ingest can still find the superseded hash and drop it from the search index.
      const hash = await hashBytes(await pdfFile.arrayBuffer());
      if (!entry.hash) entry.hash = hash;
      /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
      let doc;
      loads.beginUserLoad();
      try {
        doc = await openLibraryDoc(store, relPath, { ...entry, hash }, { deferText: true, sessions });
      } catch (err) {
        viewer._showToast(`Couldn't open “${titleOf(relPath)}” — ${failureCause(err)}.`);
        return;
      } finally {
        loads.endUserLoad();
      }
      if (doc.attachments.collection) {
        entry.portfolio = true;
        entry.lastOpened = Date.now();
        saveManifestSoon();
        await viewer._openPortfolio(doc, titleOf(relPath), { libraryHash: hash, libraryRelPath: relPath, libraryOwner: instanceId });
        return;
      }
      entry.lastOpened = Date.now();
      saveManifestSoon();
      if (entry.status === 'pending' && ingest) ingest.promoteIndex(relPath);
      // Opening straight at the target page, since a `lastPage: 0` open followed by a jump would visibly double-paint.
      const tab = await viewer._openDocAsTab(doc, titleOf(relPath), {
        libraryOwner: instanceId,
        libraryHash: hash,
        libraryRelPath: relPath,
        lastPage: target.pageN ?? 0,
        lastView: target.view ?? null,
        activate: !target.background,
        group: target.group ?? 0,
        preview: !!target.preview,
        program: !!target.program,
      });
      wrapMutators(doc, tab);
      noteMissingOrigins(tab).catch(() => {});
      /** @type {{findMatches?: ?ReturnType<typeof loads.findThroughIndex>}} */ (/** @type {unknown} */ (doc)).findMatches = loads.findThroughIndex(hash, doc);
      if (!target.background) await markHits(viewer._viewerShowing(doc));
    } finally {
      openingDocs.delete(openKey);
      settle();
    }
  };

  /** The editor group a document library click opens into. */
  const targetGroup = () => viewer._openTarget(viewer._rightGroup ? viewer._activeGroup : 0);
  /**
   * The group Alt and the menu's other entry open into.
   * With one group it is the right group, which the open creates by splitting the window.
   */
  const sideGroup = () => (viewer._rightGroup ? 1 - targetGroup() : 1);
  /**
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const openEntryHere = (relPath, entry) => openEntry(relPath, entry, { group: targetGroup() });
  /**
   * Open a document in the other group.
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   */
  const openEntrySide = (relPath, entry) => openEntry(relPath, entry, { group: sideGroup() });
  /**
   * Show a document as a preview tab, which the next preview replaces.
   * It opens where a click opens, or in `where.group`.
   * It leaves the active group as it is.
   * @param {string} relPath
   * @param {import('./libraryStore.js').LibraryDocEntry} entry
   * @param {{pageN?: number, query?: string, near?: import('./libraryDocLoads.js').NearMatches, group?: number}} [where]
   */
  const previewEntry = (relPath, entry, where = {}) => openEntry(relPath, entry, {
    ...where, group: where.group ?? targetGroup(), preview: true, program: true,
  });

  /**
   * Open the document with this hash from the document library into the group specified by `target` and return its tab.
   * @param {string} hash
   * @param {?string} path
   * @param {{group?: 0|1, preview?: boolean, program?: boolean, pageN?: number, openAddress?: string}} [target]
   * @returns {Promise<?{tab: Object, changed: boolean}>}
   */
  const openByHash = async (hash, path, target = {}) => {
    if (!store || !manifest) return null;
    let relPath = Object.keys(manifest.docs).find((p) => manifest.docs[p].hash === hash);
    const changed = !relPath && !!path && !!manifest.docs[path]?.hash;
    if (changed) relPath = path;
    if (!relPath) return null;
    const entry = manifest.docs[relPath];
    await openEntry(relPath, entry, target);
    const tab = viewer._tabs.find((t) => ownsTab(t) && t.libraryHash === entry.hash && (target.group == null || (t.group || 0) === target.group)) ?? null;
    return tab ? { tab, changed } : null;
  };

  // --- Revert to original -------------------------------------------------

  /**
   * Show the card's transient post-revert line for `ms`, then restore the normal meta line.
   * @param {string} relPath
   * @param {'reverted'|'restored'} phase
   * @param {number} ms
   */
  const showRevertFeedback = (relPath, phase, ms) => {
    if (revertFeedbackTimer !== null) window.clearTimeout(revertFeedbackTimer);
    revertFeedback = { relPath, phase };
    render();
    revertFeedbackTimer = window.setTimeout(() => {
      revertFeedbackTimer = null;
      revertFeedback = null;
      render();
    }, ms);
  };

  /**
   * The cards and rows of `relPath` in the list.
   * Recent and the shelf repeat a document, so there can be more than one.
   */
  const itemElems = (/** @type {string} */ relPath) => /** @type {HTMLElement[]} */ ([...body.querySelectorAll(`[data-rel-path="${CSS.escape(relPath)}"]`)]);
  /**
   * Return the manifest path for a tab owned by this view, or null if none matches.
   * @param {ViewerTab} tab
   */
  const pathOfTab = (tab) => {
    if (!ownsTab(tab) || !manifest) return null;
    if (tab.libraryRelPath && manifest.docs[tab.libraryRelPath]) return tab.libraryRelPath;
    return Object.keys(manifest.docs).find((p) => manifest?.docs[p].hash === tab.libraryHash) ?? null;
  };
  /**
   * Update all recognition-queue UI indicators, menus, and the desktop sleep hold.
   */
  const syncRecognition = () => {
    syncBacklog();
    syncJob();
    results.syncEmpty();
    // The menu-state event also redraws the folder-action rows.
    viewer._notifyMenuState();
    shell?.holdAwake?.(!!ingest?.inFlight.some((t) => t.kind === 'recognize' && !t.auto));
    viewer._syncRecognizePrompt();
    viewer._syncRecognizeRow();
  };
  /**
   * Queue `paths` for recognition at the user's request and start the queue.
   * @param {string[]} paths
   * @param {{urgent?: boolean, run?: import('./libraryIngest.js').RecognizeTask['run']}} [how] - `urgent` lets a single-document request start alongside indexing and while paused.
   */
  const queueRecognize = async (paths, { urgent = false, run = undefined } = {}) => {
    if (!ingest || !store || !manifest || !paths.length) return;
    for (const p of paths) {
      doneHere.delete(p);
      if (manifest.docs[p]?.status === 'pending') ingest.promoteIndex(p);
      ingest.enqueueRecognize(p, { writeManifest: false, urgent, run });
      if (revertFeedback && revertFeedback.relPath === p && revertFeedback.phase === 'reverted') {
        if (revertFeedbackTimer !== null) window.clearTimeout(revertFeedbackTimer);
        revertFeedbackTimer = null;
        revertFeedback = null;
      }
      changedPaths.add(p);
    }
    drawChanged();
    const retried = new Set(paths);
    queueRun.failed = queueRun.failed.filter((p) => !retried.has(p));
    if (failureNoticeOpen() && failureNotice) {
      const notice = failureNotice;
      notice.run.failed = notice.run.failed.filter((p) => !retried.has(p));
      if (notice.run.failed.length) noticeFailures(notice.run, notice.final);
      else hideFailureNotice();
    }
    ingest.start();
    syncRecognition();
    const undone = revertUndo && retried.has(revertUndo.relPath) && revertUndo.phase !== 'restoring' ? revertUndo : null;
    if (undone) {
      revertUndo = null;
      await store.deleteSidecarBackup(undone.hash);
    }
    await store.writeManifest(manifest);
  };
  /**
   * Remove `paths` from the recognition queue at the user's request.
   * Aborts the active run if its document is among `paths`.
   * @param {string[]} paths
   */
  const cancelRecognition = async (paths) => {
    if (!ingest || !store || !manifest) return;
    for (const p of paths) {
      ingest.dropRecognize(p);
      const entry = manifest.docs[p];
      if (entry) entry.ocrDeclined = true;
      changedPaths.add(p);
    }
    drawChanged();
    syncRecognition();
    await store.writeManifest(manifest);
  };
  /**
   * Pause or resume the recognition queue.
   * Pausing lets the current document finish before the queue stops.
   * @param {boolean} paused
   */
  const setRecognitionPaused = (paused) => {
    if (!ingest || !manifest) return;
    if (paused) manifest.recognizePaused = true;
    else delete manifest.recognizePaused;
    saveManifestSoon();
    if (!paused) ingest.start();
    syncRecognition();
  };
  /** Whether automatic recognition is enabled for newly added documents. */
  const autoRecognizeOn = () => isLibrary && !!shell && !!manifest && manifest.recognizeAuto !== false;
  /** Show or hide the recognition backlog strip based on pending pages across the document library. */
  const syncBacklog = () => {
    const list = body.querySelector(':scope > .scribe-library-rlist');
    // The row list scrolls its own items, so place the strip inside it unless the Just added row is already above the list.
    const host = list ? (list.previousElementSibling && list.previousElementSibling !== backlogStrip ? body : list) : (body.classList.contains('grid-mode') ? body : null);
    const waiting = host && ingest && manifest && autoRecognizeOn() ? ingest.unanswered() : [];
    const { noText, lowQuality } = countRecognizePages(waiting);
    const pages = noText + lowQuality;
    const shown = backlogStrip.isConnected;
    if (!host || pages <= LibraryIngest.autoPageCap) {
      backlogStrip.remove();
    } else {
      backlogText.textContent = `${countFormat.format(pages)} pages in ${countFormat.format(waiting.length)} document${waiting.length === 1 ? '' : 's'} have `
        + `${noText && lowQuality ? 'missing or low-quality' : noText ? 'missing or incomplete' : 'incomplete or low-quality'} searchable text.`;
      if (host.firstElementChild !== backlogStrip) host.prepend(backlogStrip);
    }
    if (shown !== backlogStrip.isConnected) placeBandsSoon();
  };
  backlogGo.addEventListener('click', () => { if (ingest) queueRecognize(ingest.unanswered()); });
  backlogNo.addEventListener('click', () => {
    if (!ingest || !manifest) return;
    for (const p of ingest.unanswered()) manifest.docs[p].ocrDeclined = true;
    saveManifestSoon();
    syncRecognition();
  });
  /** Turn automatic recognition on or off. */
  const toggleAutoRecognize = () => {
    if (!ingest || !manifest) return;
    manifest.recognizeAuto = !autoRecognizeOn();
    saveManifestSoon();
    if (manifest.recognizeAuto && ingest.queueWithinCap()) {
      ingest.start();
      render();
    }
    syncRecognition();
  };
  /**
   * Compute the state of the menu item that recognizes the document library.
   * @returns {{state: 'running'|'paused'|'none'} | {state: 'idle', paths: string[], pages: number}}
   */
  const recognitionRow = () => {
    if (!ingest || !manifest) return { state: 'none' };
    if (manifest.recognizePaused && ingest.recognizeLane.length) return { state: 'paused' };
    if (ingest.recognizeLane.length || ingest.inFlight.some((t) => t.kind === 'recognize')) return { state: 'running' };
    const paths = Object.keys(manifest.docs).filter(recognizable);
    if (!paths.length) return { state: 'none' };
    return { state: 'idle', paths, pages: paths.reduce((n, p) => n + (manifest?.docs[p]?.pagesToRecognize ?? 0), 0) };
  };
  /** Run the menu action for recognizing the document library. */
  const runRecognitionRow = () => {
    const row = recognitionRow();
    if (row.state === 'idle') queueRecognize(row.paths);
    else if (row.state !== 'none') setRecognitionPaused(row.state === 'running');
  };
  /** Show `paths` in the document library. */
  const showInLibrary = (/** @type {string[]} */ paths) => {
    if (!store || !manifest) return;
    const docs = manifest.docs;
    const listed = paths.filter((p) => !!docs[p]);
    if (!listed.length) return;
    const dirOf = (/** @type {string} */ p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
    const first = listed[0];
    const dir = dirOf(first);
    if (!visible) {
      columnOpen = true;
      activate({ render: false });
    } else if (form === 'column' && !columnOpen) {
      columnOpen = true;
      applyForm({ render: false });
    }
    storageOpen = false;
    if (colSearchOpen) setColSearch(false, { still: true });
    if (dir !== currentDir) openDir(dir);
    else clearSearch({ render: false });
    selectedPaths.clear();
    for (const p of listed) if (dirOf(p) === dir) selectedPaths.add(p);
    selAnchor = first;
    const groupBy = groupField ? store.details?.fields.find((f) => f.key === groupField) : null;
    if (groupBy) {
      for (const p of selectedPaths) {
        const values = fieldValuesOf(p, groupBy);
        for (const v of values.length ? values : [NO_VALUE]) foldedGroups.delete(v);
      }
    }
    render({ revealSelection: true });
  };
  /** Whether a walk of the store is under way. */
  let walkRunning = false;
  /** Whether the walk indicator's 300 ms delay has elapsed. */
  let walkShown = false;
  /** @type {number | undefined} */
  let walkTimer;
  /** Latest `done` and `total` counts for the index lanes. */
  let indexCounts = { done: 0, total: 0 };
  /** The running index task's counts from the queue's last progress event. */
  let taskCounts = { done: 0, total: 0 };
  /** Whether a task has begun since the queue last reported its loop ended. */
  let ranSinceEnd = false;
  /** Candidate status strings for the strip, widest first. */
  let jobTexts = [''];
  /** Whether the strip is showing the resting paused control. */
  let jobResting = false;
  /**
   * What the path bar's job strip shows for one queue state.
   * @typedef {{texts: string[], frac: number, alive: boolean, button: ?('pause'|'resume'|'recognize-pause'|'recognize-resume'|'recognize-cancel'),
   *   disabled: boolean, resting: boolean}} PathBarJob
   */
  /**
   * The last recognizing job shown in the path bar strip.
   * @type {?PathBarJob}
   */
  let jobRecognizing = null;
  /** @type {?string} The indexing state the menus last drew. */
  let menuIndexingState = null;
  /**
   * Bulk-indexing state surfaced by the Pause/Resume Indexing menu items.
   * @returns {'running'|'paused'|'idle'}
   */
  const indexingState = () => {
    if (!ingest) return 'idle';
    if (ingest.bulkPaused) return 'paused';
    return ingest.discoveryLane.length || ingest.inFlight.some((t) => t.bulk) ? 'running' : 'idle';
  };
  /** Redraw the Pause Indexing rows when the indexing state changes, and tell the desktop shell. */
  const syncIndexingMenu = () => {
    const state = indexingState();
    if (state === menuIndexingState) return;
    menuIndexingState = state;
    syncFolderRows();
    viewer._notifyMenuState();
  };
  /** Take the job's elements out of the path bar. */
  const clearJob = () => {
    pathBar.classList.remove('busy', 'held', 'live');
    jobRecognizing = null;
    ringTurn?.cancel();
    ringTurn = null;
    ringCoasting = false;
    // Remove rather than hide so an idle bar's textContent is the path alone.
    jobElem.remove();
    jobBtn.remove();
    jobHair.remove();
  };
  /** Draw the queue's state in the path bar, or give the bar back to the path. */
  const syncJob = () => {
    // Check ocrQueued so a canceled recognition task leaves the path bar before its in-flight run finishes aborting.
    // Match finished so a completed run stays in the path bar until onDocDone.
    const finished = ingest?.recognized?.outcome === 'done' ? ingest.recognized.relPath : null;
    // Exclude tasks back in recognizeLane because a language-load failure re-queues the task before it leaves inFlight.
    const recognizing = ingest?.inFlight.find((t) => t.kind === 'recognize' && (!!manifest?.docs[t.relPath]?.ocrQueued || t.relPath === finished)
      && !ingest.recognizeLane.some((r) => r.relPath === t.relPath)) ?? null;
    // Exclude queueRun.lastDone because a finished task stays in inFlight with ocrQueued cleared during onDocDone until ingest removes it.
    const aborting = !recognizing && !!ingest?.inFlight.some((t) => t.kind === 'recognize' && t.relPath !== queueRun.lastDone);
    const task = ingest?.inFlight.filter((t) => t.kind !== 'recognize').pop() ?? null;
    const bulkInFlight = !!ingest?.inFlight.some((t) => t.bulk);
    const paused = !!ingest?.bulkPaused;
    const left = ingest?.pendingCount() ?? 0;
    const held = !!manifest?.recognizePaused;
    const waiting = ingest?.recognizeLane.length ?? 0;
    /** @type {?PathBarJob} */
    let job = null;
    let live = false;
    if (recognizing) {
      const done = ingest?.recognizeDone ?? 0;
      const total = done + waiting;
      // Pausing lets the active document finish and only holds back queued ones, so an urgent run with nothing unpaused behind it shows Cancel.
      const alone = !!recognizing.urgent && (!waiting || held);
      job = {
        texts: [`Recognizing ${done} of ${total}`, `${done} of ${total}`, 'Recognizing'],
        frac: queueRun.jobShown,
        alive: false,
        button: alone ? 'recognize-cancel' : held ? 'recognize-resume' : 'recognize-pause',
        // The Accurate tail cannot be interrupted.
        disabled: alone && !!activeRun?.finishing,
        resting: false,
      };
      jobRecognizing = job;
      live = true;
    } else if (waiting && jobRecognizing && !aborting && batchContinues()) {
      // Between two documents of a batch the strip keeps the last document's job, so it is not detached and re-attached within one frame.
      job = { ...jobRecognizing, frac: queueRun.jobShown };
      live = true;
    } else if (task) {
      const { done, total } = taskCounts;
      const verb = paused && bulkInFlight ? 'Pausing…' : 'Indexing';
      job = {
        // Omit `done of total` while paused, since `total` includes the paused `discoveryLane` tasks.
        texts: paused ? [verb] : [`${verb} ${done} of ${total}`, `${done} of ${total}`, verb],
        frac: total ? done / total : 0,
        alive: paused,
        button: paused ? 'resume' : (bulkInFlight || ingest?.discoveryLane.length ? 'pause' : null),
        disabled: false,
        resting: false,
      };
    } else if (held && waiting) {
      // Leaving the `live` state stops `fillFrame`, so catch `jobShown` up to the finished-page fraction for the pause.
      queueRun.jobShown = Math.max(queueRun.jobShown, lanePageFill());
      job = {
        texts: [`Paused · ${waiting} left`, `${waiting} left`, 'Paused'], frac: queueRun.jobShown, alive: false, button: 'recognize-resume', disabled: false, resting: true,
      };
    } else if (paused && left) {
      job = {
        texts: [`${left} left`], frac: indexCounts.total ? indexCounts.done / indexCounts.total : 0, alive: false, button: 'resume', disabled: false, resting: true,
      };
    } else if (walkShown) {
      job = {
        texts: ['Looking for PDFs…'], frac: 0, alive: true, button: null, disabled: false, resting: false,
      };
    }
    jobResting = !!job?.resting;
    if (storageBusy.has('index') && storageSheet?.el.isConnected) storageSheet.fill();
    if (!job) {
      clearJob();
      syncIndexingMenu();
      return;
    }
    // Suppress transitions on re-attach because spinRing flushes style while jobElem and jobHair still hold the previous job's --f.
    const fresh = !jobElem.isConnected;
    if (fresh) {
      pathBar.append(jobElem, jobBtn, jobHair);
      jobArc.style.transition = 'none';
      jobHair.style.transition = 'none';
    }
    if (live && ringTurn) {
      // A recognizing job's ring is anchored at 12 o'clock from its first frame, so a spin left by a walk or a pause ends at once instead of coasting.
      ringTurn.cancel();
      ringTurn = null;
      ringCoasting = false;
    }
    pathBar.classList.toggle('live', live);
    spinRing(job.alive);
    jobElem.style.setProperty('--f', job.frac.toFixed(4));
    jobHair.style.setProperty('--f', job.frac.toFixed(4));
    if (live) fillWake();
    if (fresh) {
      void jobElem.offsetWidth;
      jobArc.style.transition = '';
      jobHair.style.transition = '';
    }
    jobTexts = job.texts;
    jobBtn.hidden = !job.button;
    jobBtn.textContent = job.button === 'recognize-cancel' ? 'Cancel' : job.button === 'resume' || job.button === 'recognize-resume' ? 'Resume' : 'Pause';
    jobBtn.dataset.act = job.button ?? '';
    jobBtn.disabled = job.disabled;
    fitPathBar();
    syncIndexingMenu();
  };
  let jobTickRaf = 0;
  let jobTickAgain = false;
  /** Update the path-bar progress strip and search summary at most once per animation frame. */
  const syncJobTick = () => {
    if (jobTickRaf) {
      jobTickAgain = true;
      return;
    }
    syncJob();
    results.syncEmpty();
    const frame = () => {
      jobTickRaf = 0;
      if (destroyed || !jobTickAgain) return;
      jobTickAgain = false;
      syncJob();
      results.syncEmpty();
      jobTickRaf = requestAnimationFrame(frame);
    };
    jobTickRaf = requestAnimationFrame(frame);
  };
  /** Pause bulk indexing. */
  const pauseIndexing = () => {
    if (!ingest || ingest.bulkPaused) return;
    ingest.bulkPaused = true;
    syncJob();
    results.syncEmpty();
  };
  /** Resume paused bulk indexing. */
  const resumeIndexing = () => {
    if (!ingest || !ingest.bulkPaused) return;
    ingest.bulkPaused = false;
    ingest.start();
    syncJob();
    results.syncEmpty();
  };
  /** Pause or resume bulk indexing. */
  const toggleIndexingPause = () => {
    const state = indexingState();
    if (state === 'paused') resumeIndexing();
    else if (state === 'running') pauseIndexing();
  };
  /**
   * Show or update the banner for a recognition queue's failures.
   * @param {{done: number, failed: string[]}} run
   * @param {boolean} final - Whether the queue has drained.
   */
  const noticeFailures = (run, final) => {
    const { failed, done } = run;
    if (!failed.length) return;
    const others = failed.length - 1;
    const named = `“${titleOf(failed[0])}”${others ? ` and ${others} other${others === 1 ? '' : 's'}` : ''}`;
    const actions = [
      { label: failed.length > 1 ? `Retry ${failed.length}` : 'Retry', onClick: () => queueRecognize(run.failed.slice()) },
      { label: 'Show in library', onClick: () => showInLibrary(run.failed.slice()) },
    ];
    /** @type {'danger'|'warn'} */
    let kind = 'danger';
    let text;
    if (!final) {
      const left = ingest?.recognizeLane.length ?? 0;
      const toGo = left === 0 ? '' : left === 1 ? '; 1 document is still to go' : `; ${left} documents are still to go`;
      text = `Text recognition didn’t finish for ${named}. ${others ? 'They were' : 'It was'} left unchanged${toGo}.`;
    } else if (done === 0) {
      text = `Text recognition didn’t finish for ${named}. ${others ? 'They were' : 'It was'} left unchanged.`;
    } else {
      text = `Recognized ${done} of ${done + failed.length} documents. ${failed.length} didn’t finish and ${others ? 'were' : 'was'} left unchanged: ${named}.`;
      kind = 'warn';
    }
    viewer._showBanner(text, { kind, actions });
    failureNotice = { run, final, text };
  };
  /** Whether the viewer's active banner is still this instance's failure notice. */
  const failureNoticeOpen = () => !!failureNotice && !!viewer._banner && viewer._banner.style.display !== 'none' && viewer._banner.querySelector('.scribe-banner-text')?.textContent === failureNotice.text;
  /** Dismiss this instance's failure banner if it is still open. */
  const hideFailureNotice = () => {
    if (failureNoticeOpen()) viewer._hideBanner();
    failureNotice = null;
  };
  /**
   * Clear run and revert state when leaving the store.
   * Detaches the current ingest's callbacks.
   */
  const resetRunState = () => {
    doneHere.clear();
    silentStops.clear();
    activeRun = null;
    queueRun = newQueueRun();
    backlogStrip.remove();
    shell?.holdAwake?.(false);
    hideFailureNotice();
    window.clearTimeout(walkTimer);
    walkRunning = false;
    walkShown = false;
    indexCounts = { done: 0, total: 0 };
    taskCounts = { done: 0, total: 0 };
    ranSinceEnd = false;
    menuIndexingState = null;
    clearJob();
    if (ingestRenderTimer !== null) {
      window.clearTimeout(ingestRenderTimer);
      ingestRenderTimer = null;
    }
    if (drainRebuildRaf) {
      cancelAnimationFrame(drainRebuildRaf);
      drainRebuildRaf = 0;
    }
    if (fillRaf) {
      cancelAnimationFrame(fillRaf);
      fillRaf = 0;
    }
    if (revertFeedbackTimer !== null) {
      window.clearTimeout(revertFeedbackTimer);
      revertFeedbackTimer = null;
    }
    revertFeedback = null;
    if (revertUndo) {
      const { hash } = revertUndo;
      revertUndo = null;
      store?.deleteSidecarBackup(hash).catch(() => { });
    }
    if (ingest) {
      ingest.onProgress = undefined;
      ingest.onDocDone = undefined;
    }
  };

  /**
   * Discard unsaved edits on tabs holding `hash` and wait for any in-flight save to finish.
   * @param {string} hash
   */
  const quietTabsFor = async (hash) => {
    for (const tab of viewer._tabs) {
      if (tab.libraryHash !== hash || !ownsTab(tab)) continue;
      const landing = viewer._modes.commitInFlight(tab);
      if (landing) await landing;
      if (viewer._modes.dirty(tab)) await viewer._modes.settleTab(tab, 'discard');
      tab.libraryDirty = false;
      while (tab.librarySaving) await tab.librarySaving;
    }
  };
  /**
   * Reopen every viewer tab holding `hash` in place from its saved files.
   * Portfolio tabs close instead.
   * @param {string} hash
   */
  const reloadTabsFor = async (hash) => {
    sessions.invalidate(hash);
    for (const tab of viewer._tabs.filter((t) => t.libraryHash === hash && ownsTab(t) && !t.view)) {
      const docs = manifest?.docs ?? {};
      const relPath = tab.libraryRelPath && docs[tab.libraryRelPath]?.hash === hash ? tab.libraryRelPath : Object.keys(docs).find((p) => docs[p].hash === hash);
      const entry = relPath ? docs[relPath] : null;
      const shown = viewer._viewerShowing(tab.doc);
      const page = shown ? shown.state.cp.n : (tab.lastPage ?? 0);
      /** @type {?import('../basic-viewer/pdf-viewer.js').ProvisionalSeed} */
      let seed = null;
      if (relPath && entry && !entry.portfolio) {
        // Drop the old sidecar's page dimensions so makeSeed does not apply them to the reopened document.
        delete entry.pageDims;
        seed = await loads.makeSeed(relPath, entry, page).catch(() => null);
      }
      if (!seed || !entry) {
        tab.libraryDirty = false;
        viewer._closeTab(viewer._tabs.indexOf(tab), { force: true });
        continue;
      }
      const { doc } = seed;
      entry.pageCount = doc.pageMetrics.length;
      entry.pageDims = doc.pageMetrics.map((pm) => [
        Math.round(pm.dims.width * 100) / 100, Math.round(pm.dims.height * 100) / 100, pm.rotation || 0,
      ]);
      saveManifestSoon();
      tab.libraryDirty = false;
      tab.libraryRecognized = false;
      await viewer._replaceTabDoc(tab, seed);
      wrapMutators(doc, tab);
      sessions.lendTab(hash, doc);
      noteMissingOrigins(tab).catch(() => {});
    }
  };

  /**
   * Put the document back to the file as it was imported.
   * The old sidecar goes to its one undo slot first, so the feedback line can offer an undo.
   * @param {string} relPath
   */
  const runRevert = async (relPath) => {
    const entry = manifest?.docs[relPath];
    if (!store || !ingest || !entry || !entry.hash) return;
    await quietTabsFor(entry.hash);
    await store.backupSidecar(entry.hash);
    await store.deleteSidecar(entry.hash);
    revertUndo = {
      relPath, hash: entry.hash, editedAt: entry.editedAt, recognizedAt: entry.recognizedAt, phase: 'reverting',
    };
    if (ingest.dropRecognize(relPath)) silentStops.add(relPath);
    await ingest.enqueue(relPath, {}, { resetSidecar: true, writeManifest: false });
    await reloadTabsFor(entry.hash);
    await store.writeManifest(ingest.manifest);
    render();
    ingest.start();
  };

  /** Restore the backed-up sidecar and rebuild the derived data from it. */
  const undoRevert = async () => {
    if (!store || !ingest || !manifest || !revertUndo || revertUndo.phase !== 'reverted') return;
    const {
      relPath, hash, editedAt, recognizedAt,
    } = revertUndo;
    const entry = manifest.docs[relPath];
    if (!entry || entry.hash !== hash) return;
    if (!(await store.restoreSidecarBackup(hash))) return;
    await quietTabsFor(hash);
    if (editedAt) entry.editedAt = editedAt;
    if (recognizedAt) entry.recognizedAt = recognizedAt;
    revertUndo.phase = 'restoring';
    if (revertFeedbackTimer !== null) {
      window.clearTimeout(revertFeedbackTimer);
      revertFeedbackTimer = null;
    }
    revertFeedback = null;
    await ingest.enqueue(relPath, {}, { writeManifest: false });
    await reloadTabsFor(hash);
    await store.writeManifest(ingest.manifest);
    render();
    ingest.start();
  };

  /** @type {?HTMLElement} */
  let confirmScrim = null;
  /** @type {?() => void} */
  let confirmClose = null;

  /**
   * @param {{title: string, name: string, meta: string, intro: string, items: string[], note: string, confirmLabel: string, alt?: {label: string, danger?: boolean}, danger?: boolean}} spec
   *   An `alt` adds a second button beside Cancel, and an empty `confirmLabel` hides the confirm button.
   *   `danger` is off for a confirmation that deletes nothing.
   * @returns {Promise<?('confirm'|'alt')>} Null when the dialog was dismissed.
   */
  const openStorageConfirm = (spec) => new Promise((resolve) => {
    confirmClose?.();
    const opener = /** @type {?HTMLElement} */ (document.activeElement);
    const scrim = document.createElement('div');
    scrim.className = 'scribe-library-confirm-scrim';
    const dlg = document.createElement('div');
    dlg.className = 'scribe-library-confirm';
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    const ttl = document.createElement('div');
    ttl.className = 'ttl';
    ttl.id = 'scribe-library-confirm-title';
    ttl.textContent = spec.title;
    dlg.setAttribute('aria-labelledby', ttl.id);
    const id = document.createElement('div');
    id.className = 'id';
    const glyph = document.createElement('span');
    glyph.className = 'fth';
    glyph.innerHTML = FOLDER_SVG;
    const idText = document.createElement('div');
    const n = document.createElement('div');
    n.className = 'n';
    n.textContent = spec.name;
    const m = document.createElement('div');
    m.className = 'm';
    m.textContent = spec.meta;
    idText.append(n, m);
    id.append(glyph, idText);
    const intro = document.createElement('div');
    intro.textContent = spec.intro;
    const list = document.createElement('ul');
    for (const text of spec.items) {
      const li = document.createElement('li');
      li.textContent = text;
      list.appendChild(li);
    }
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = spec.note;
    const foot = document.createElement('div');
    foot.className = 'foot';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    /** @type {?HTMLButtonElement} */
    let alt = null;
    if (spec.alt) {
      alt = document.createElement('button');
      alt.type = 'button';
      alt.className = spec.alt.danger ? 'danger' : '';
      alt.textContent = spec.alt.label;
    }
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = spec.danger === false ? 'primary' : 'danger';
    confirm.textContent = spec.confirmLabel;
    confirm.hidden = !spec.confirmLabel;
    foot.append(cancel, ...(alt ? [alt] : []), confirm);
    intro.hidden = !spec.intro;
    list.hidden = !spec.items.length;
    note.hidden = !spec.note;
    dlg.append(ttl, id, intro, list, note, foot);
    scrim.appendChild(dlg);
    // The column can be narrower than the dialog, so there the dialog is centered on the whole viewer.
    (form === 'column' ? viewer.pdfViewerElem : surface).appendChild(scrim);
    confirmScrim = scrim;
    /** @param {?('confirm'|'alt')} result */
    const close = (result) => {
      scrim.remove();
      document.removeEventListener('keydown', onKey, true);
      if (confirmScrim === scrim) {
        confirmScrim = null;
        confirmClose = null;
      }
      if (!result && opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(result);
    };
    confirmClose = () => close(null);
    /** @param {KeyboardEvent} e */
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(null);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const order = /** @type {HTMLElement[]} */ ([cancel, alt, confirm].filter((el) => el && !el.hidden));
        const at = order.indexOf(/** @type {HTMLElement} */(document.activeElement));
        order[(at + (e.shiftKey ? -1 : 1) + order.length) % order.length]?.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    scrim.addEventListener('pointerdown', (e) => {
      if (e.target === scrim) close(null);
    });
    cancel.addEventListener('click', () => close(null));
    alt?.addEventListener('click', () => close('alt'));
    confirm.addEventListener('click', () => close('confirm'));
    cancel.focus();
  });

  /**
   * The counts as a phrase, such as "saved work for 3 documents and details for 2 documents", with a zero count left out.
   * @param {number} notes @param {number} details
   */
  const takenText = (notes, details) => [
    notes ? `saved work for ${notes} document${notes === 1 ? '' : 's'}` : '',
    details ? `details for ${details} document${details === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' and ') || 'nothing';

  /**
   * A root folder that is not open, as the Library Storage sheet lists it.
   * @typedef {Awaited<ReturnType<typeof LibraryStore.inventory>>[number]} OtherFolder
   */

  /**
   * The saved work and details a root folder that is not open holds in the app, as phrases and confirmation lines.
   * @param {OtherFolder} item
   */
  const workText = (item) => {
    const { work } = item;
    const hasWork = work.files > 0 || work.unknown;
    const hasDetails = work.details > 0 || work.detailsFile;
    const savedText = work.unknown ? 'saved edits and OCR (not counted)' : `annotations, edits, and OCR for ${work.files} document${work.files === 1 ? '' : 's'}`;
    const detailsText = work.details ? `details for ${work.details} document${work.details === 1 ? '' : 's'}` : 'detail field definitions';
    return {
      hasWork,
      hasDetails,
      savedText,
      detailsText,
      notesLine: hasWork ? `Changes made in this app${work.unknown ? ' (not counted)' : ` to ${work.files} document${work.files === 1 ? '' : 's'}`}, including edits, annotations, and OCR` : '',
      detailsLine: hasDetails ? (work.details ? `Document details for ${work.details} document${work.details === 1 ? '' : 's'} (titles, authors, tags, and other fields)` : 'Saved detail field definitions') : '',
    };
  };
  /**
   * A root folder's document count and last opening, for the line under its name.
   * @param {OtherFolder} item
   */
  const folderFacts = (item) => [
    item.docs ? `${item.docs} document${item.docs === 1 ? '' : 's'}` : '',
    item.lastOpened ? `last opened ${listDateFormat.format(item.lastOpened)}` : '',
  ].filter(Boolean).join(' · ');
  /**
   * Confirmation bullet lines for the data kept in this app for a closed root folder.
   * @param {OtherFolder} item
   * @param {boolean} [reconnecting] - Whether to note on the cache line that reconnecting skips re-indexing.
   */
  const keptLines = (item, reconnecting = false) => {
    const { notesLine, detailsLine } = workText(item);
    const cached = item.sizes.previews + item.sizes.index;
    return [notesLine, detailsLine, cached ? `Page previews, search index, and covers${reconnecting ? ', without re-indexing' : ''}` : ''].filter(Boolean);
  };

  const docHashes = () => new Set(Object.values(manifest?.docs ?? {}).map((e) => e.hash).filter(Boolean));

  /**
   * Saved work recoverable into `s` from another root folder, and how many documents would gain saved work and details.
   * @param {LibraryStore} s
   * @param {{id: string, available: boolean}} item
   * @returns {Promise<{from: ?import('./libraryStore.js').DocsDir, n: number, details: number}>}
   */
  const recoverableFrom = async (s, item) => {
    // Skip reachable root folders that still use their own saved work when they share a PDF with this one.
    const from = item.available ? null : await LibraryStore.appDocs(item.id, false).catch(() => null);
    if (!from) return { from, n: 0, details: 0 };
    return { from, n: (await s.savedWorkToTake(from, docHashes())).length, details: manifest ? await s.detailsToTake(from, manifest.docs).catch(() => 0) : 0 };
  };

  /**
   * Copy or move matching saved work and details from `from` into the open root folder for documents that have none, then re-index them.
   * @param {import('./libraryStore.js').DocsDir} from
   * @param {boolean} move - Whether each file leaves `from`.
   * @returns {Promise<{notes: number, details: number, cancelled?: boolean}>} How many documents received saved work, and how many details.
   *   `cancelled` says the question about unsaved edits was cancelled, and nothing was taken.
   */
  const takeSavedWork = async (from, move) => {
    if (!store || !manifest || !ingest) return { notes: 0, details: 0 };
    const s = store;
    // Settle dirty sessions before scanning sidecars so an unsaved session on a pristine document is not overwritten by `from`.
    const unsaved = viewer._modes.dirtyTabs().filter(ownsTab);
    if (unsaved.length) {
      const answer = await viewer._askSession(unsaved, 'leave');
      if (answer === 'cancel') return { notes: 0, details: 0, cancelled: true };
      for (const t of unsaved) if (!(await viewer._modes.settleTab(t, answer))) return { notes: 0, details: 0, cancelled: true };
      if (store !== s || !manifest || !ingest) return { notes: 0, details: 0, cancelled: true };
    }
    for (const tab of viewer._tabs) await saveTabIfDirty(tab);
    const taken = await s.savedWorkToTake(from, docHashes());
    await s.takeSavedWork(from, taken, move);
    const details = await s.takeDetails(from, manifest.docs, move);
    if (store !== s || !manifest || !ingest) return { notes: taken.length, details };
    for (const [relPath, entry] of Object.entries(manifest.docs)) {
      if (!taken.includes(entry.hash)) continue;
      const recognizing = !!entry.ocrQueued || ingest.inFlight.some((t) => t.kind === 'recognize' && t.relPath === relPath);
      if (ingest.dropRecognize(relPath)) silentStops.add(relPath);
      await ingest.enqueue(relPath, {}, { writeManifest: false });
      if (recognizing) await ingest.enqueueRecognize(relPath, { writeManifest: false });
    }
    for (const hash of taken) await reloadTabsFor(hash);
    await s.writeManifest(ingest.manifest);
    render();
    ingest.start();
    return { notes: taken.length, details };
  };

  /**
   * Prompt to recover matching saved work from unreachable root folders when a root folder opens for the first time.
   */
  const offerSavedWork = async () => {
    if (!store || !manifest) return;
    const s = store;
    s.unrecorded = false;
    const sources = [];
    for (const item of await LibraryStore.inventory()) {
      const { from, n, details } = item.id === s.id ? { from: null, n: 0, details: 0 } : await recoverableFrom(s, item);
      if (from && (n || details)) {
        sources.push({
          from, n, details, name: item.name,
        });
      }
    }
    if (!sources.length || store !== s) return;
    const n = sources.reduce((sum, source) => sum + source.n, 0);
    const details = sources.reduce((sum, source) => sum + source.details, 0);
    const names = [...new Set(sources.map((source) => (source.name ? `“${source.name}”` : 'an unknown folder')))];
    const choice = await openStorageConfirm({
      title: `Recover saved work for ${s.root.name}?`,
      name: s.root.name,
      meta: `Matching saved work found from ${names.join(' and ')}`,
      intro: `Move matching saved work to ${s.root.name}:`,
      items: [
        n ? `Changes made in this app to ${n} document${n === 1 ? '' : 's'}, including edits, annotations, and OCR` : '',
        details ? `Document details for ${details} document${details === 1 ? '' : 's'} (titles, authors, tags, and other fields)` : '',
      ].filter(Boolean),
      note: 'If you cancel, this data remains available in Library storage.',
      confirmLabel: 'Recover',
      danger: false,
    });
    if (!choice || store !== s) return;
    const taken = { notes: 0, details: 0 };
    for (const source of sources) {
      const t = await takeSavedWork(source.from, true);
      if (t.cancelled) return;
      taken.notes += t.notes;
      taken.details += t.details;
    }
    viewer._showToast(`Recovered ${takenText(taken.notes, taken.details)}.`);
  };

  /** @type {?Element} */
  let storageReturnFocus = null;

  /**
   * Measure the other folders' data and draw their rows.
   * @param {LibraryStore} s
   */
  const measureOthers = async (s) => {
    try {
      const others = (await LibraryStore.inventory()).filter((item) => item.id !== s.id);
      const recoverable = new Map();
      for (const item of others) {
        const { n, details } = await recoverableFrom(s, item);
        recoverable.set(item.id, { n, details });
      }
      if (store !== s || !storageOpen) return;
      storageInventory = others;
      storageRecoverable = recoverable;
      storageFresh.add('others');
      render();
    } catch { /* The rows keep their placeholders. */ }
  };
  /**
   * Ask, then delete everything the app keeps for a root folder that is not open, and drop it from Recent.
   * @param {OtherFolder} item
   * @returns {Promise<boolean>} Whether the data was deleted.
   */
  const forgetFolderData = async (item) => {
    const who = item.name ?? 'this folder';
    const { work } = item;
    const {
      hasWork, hasDetails, savedText, detailsText,
    } = workText(item);
    const inAppSummary = [hasWork ? savedText : '', hasDetails ? detailsText : ''].filter(Boolean).join(' · ');
    const meta = inAppSummary ? `${inAppSummary.charAt(0).toUpperCase()}${inAppSummary.slice(1)}`
      : (item.notesBeside ? 'Saved work is in the folder' : folderFacts(item));
    const losing = hasWork || hasDetails;
    let forgetNote;
    if (hasWork) {
      forgetNote = `Changes made in this app are not saved into your PDF files. Your original PDF files${item.name ? ` in ${item.name}` : ''}, including any annotations or text already in them,${item.notesBeside ? ` and saved work in ${who}/.scribe` : ''} stay untouched.`;
    } else if (hasDetails) {
      forgetNote = `Your PDF files${item.name ? ` in ${item.name}` : ''}${item.notesBeside ? ` and saved work in ${who}/.scribe` : ''} stay untouched.`;
    } else if (item.notesBeside) {
      forgetNote = `Saved work in ${who}/.scribe and your PDF files stay untouched. This cannot be undone.`;
    } else {
      forgetNote = `${item.name ? `Your PDF files in ${item.name} stay untouched. ` : ''}This cannot be undone.`;
    }
    const ok = await openStorageConfirm({
      title: item.handle ? `Forget ${who}?` : `Delete saved data for ${who}?`,
      name: who,
      meta,
      intro: losing ? 'This cannot be undone:' : `This removes cached data for ${who} from this app:`,
      items: [
        hasWork ? `Deletes all changes stored in this app${work.unknown ? '' : ` for ${work.files} document${work.files === 1 ? '' : 's'}`}, including edits, annotations, and OCR` : '',
        hasDetails ? (work.details
          ? `Deletes all document details stored in this app for ${work.details} document${work.details === 1 ? '' : 's'} (titles, authors, tags, and other fields)`
          : 'Deletes saved detail field definitions') : '',
        'Clears sort order, search index, covers, and cached previews',
        item.listed ? `Removes ${who} from Recent folders` : '',
      ].filter(Boolean),
      note: forgetNote,
      confirmLabel: item.handle ? 'Forget folder' : 'Delete',
    });
    if (!ok) return false;
    await LibraryStore.deleteAppData(item.id);
    if (item.handle) await LibraryStore.forgetFolder(item.handle);
    recentFolders = await LibraryStore.recentFolders();
    publishFolders();
    return true;
  };
  /**
   * Ask where a remembered root folder is now, and bind what the app keeps for it to that place.
   * @param {OtherFolder} item
   * @returns {Promise<?FileSystemDirectoryHandle>} The folder once reconnected, else null.
   */
  const locateFolder = async (item) => {
    const who = item.name ?? 'this folder';
    /** @type {FileSystemDirectoryHandle} */
    let handle;
    try {
      handle = await LibraryStore.pickDirectory();
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) viewer._showToast(`Couldn't open the folder — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'something went wrong'}.`);
      return null;
    }
    const known = await LibraryStore.recordFor(handle);
    if ((known?.id && known.id !== item.id) || (store && await sameEntry(store.root, handle))) {
      shell?.folderPickCancel?.();
      await openStorageConfirm({
        title: `“${handle.name}” is already connected`,
        name: handle.name,
        meta: store && known?.id === store.id ? 'Currently open' : 'Tracked as a separate library',
        intro: `Choose a different folder to reconnect ${who}.`,
        items: [],
        note: '',
        confirmLabel: '',
        danger: false,
      });
      return null;
    }
    const kept = await LibraryStore.manifestIn(item.id);
    const match = kept ? await LibraryStore.matchFolder(handle, kept) : { checked: 0, found: 0, moved: 0 };
    const hits = match.found + match.moved;
    if (!match.checked || hits < Math.ceil(match.checked * 0.8)) {
      const evidence = !match.checked ? `${who} has no indexed documents to compare`
        : hits === 0 ? `No checked documents from ${who} were found here`
          : `${hits} of ${match.checked} checked documents from ${who} were found here`;
      const lines = keptLines(item);
      const choice = await openStorageConfirm({
        title: `Reconnect ${who} to “${handle.name}”?`,
        name: handle.name,
        meta: evidence,
        intro: `Reconnecting links “${handle.name}” to the saved data for ${who}${lines.length ? ':' : '.'}`,
        items: lines,
        note: 'Missing documents will be marked missing, and new documents in this folder will be indexed.',
        confirmLabel: 'Reconnect anyway',
        danger: false,
      });
      if (!choice) {
        shell?.folderPickCancel?.();
        return null;
      }
    }
    const dir = await LibraryStore.relink(handle, item.id);
    if (dir) folderDirs.set(item.id, dir);
    recentFolders = await LibraryStore.recentFolders();
    publishFolders();
    return handle;
  };
  /**
   * Tell the user a remembered root folder is not where it was, and offer to locate or forget it.
   * @param {FileSystemDirectoryHandle} handle
   * @param {LibraryStore} s - The store made for the folder's record.
   */
  const offerMissingFolder = async (handle, s) => {
    const [work, sizes, record] = await Promise.all([LibraryStore.savedWorkIn(s.id), LibraryStore.sizesIn(s.id), LibraryStore.folderRecordIn(s.id)]);
    /** @type {OtherFolder} */
    const item = {
      id: s.id, handle, name: handle.name, listed: true, available: false, notesBeside: !!s.notesBeside, sizes, work, docs: work.docs, lastOpened: record.lastOpened, path: null,
    };
    const lines = keptLines(item);
    const choice = await openStorageConfirm({
      title: `“${handle.name}” was not found`,
      name: handle.name,
      meta: folderFacts(item) || 'Folder not found',
      intro: 'This folder could not be found. It may have been moved, renamed, deleted, or placed on a disconnected drive. Data stored in this app:',
      items: lines.length ? lines : ['Recent folders entry'],
      note: 'Select Locate to reconnect this data to the folder\'s current location, or Forget to delete it.',
      confirmLabel: 'Locate',
      danger: false,
      alt: { label: 'Forget', danger: true },
    });
    if (choice === 'alt') await forgetFolderData(item);
    else if (choice === 'confirm') {
      const found = await locateFolder(item);
      if (found) await openRecentFolder(found);
    }
  };
  /**
   * Offer to reconnect a newly picked root folder to the data of a remembered folder that is no longer at its place and holds its documents.
   * @param {LibraryStore} s
   * @returns {Promise<LibraryStore>} The store to open, reconnected or as picked.
   */
  const offerReconnect = async (s) => {
    if (!s.unrecorded) return s;
    const candidates = [];
    for (const r of await LibraryStore.recentRecords()) {
      if (!r.id || typeof r.notesBeside !== 'boolean' || r.id === s.id || await LibraryStore.folderExists(r.handle)) continue;
      const kept = await LibraryStore.manifestIn(r.id);
      if (!kept) continue;
      const match = await LibraryStore.matchFolder(s.root, kept);
      if (match.checked && match.found >= Math.ceil(match.checked * 0.8)) candidates.push(r);
    }
    if (candidates.length !== 1) return s;
    const [r] = candidates;
    const id = /** @type {string} */ (r.id);
    const [work, sizes, record] = await Promise.all([LibraryStore.savedWorkIn(id), LibraryStore.sizesIn(id), LibraryStore.folderRecordIn(id)]);
    /** @type {OtherFolder} */
    const item = {
      id, handle: r.handle, name: r.handle.name, listed: r.listed !== false, available: false, notesBeside: !!r.notesBeside, sizes, work, docs: work.docs, lastOpened: record.lastOpened, path: null,
    };
    const lines = keptLines(item, true);
    const choice = await openStorageConfirm({
      title: `Reconnect “${r.handle.name}”?`,
      name: s.root.name,
      meta: folderFacts(item) || `Matches documents from “${r.handle.name}”`,
      intro: `This folder contains the documents from “${r.handle.name}”, which is no longer at its original location.${lines.length ? ' Reconnecting restores:' : ''}`,
      items: lines,
      note: 'If you cancel, this folder opens as a new library and the older data remains in Library storage.',
      confirmLabel: 'Reconnect',
      danger: false,
    });
    if (!choice) return s;
    const dir = await LibraryStore.relink(s.root, id, s.id);
    await LibraryStore.deleteAppData(s.id);
    if (dir) folderDirs.set(id, dir);
    const linked = await LibraryStore.forHandle(s.root);
    linked.unrecorded = false;
    return linked;
  };
  const openStorage = async () => {
    if (!store) return;
    const s = store;
    const persistedP = shell || !navigator.storage?.persisted ? null : navigator.storage.persisted().catch(() => null);
    if (!storageOpen || !visible || surface.style.display === 'none') {
      storageOpen = true;
      storageSizes = null;
      storageWork = null;
      storageInventory = null;
      storageOthersOpen = false;
      storageReturnFocus = null;
      if (columnReady()) columnOpen = true;
      if (!visible) activate({ render: false });
      else if (surface.style.display === 'none') applyForm({ render: false });
      // navigator.storage.persisted() reads no files, and awaiting it once avoids lengthening the location text after first paint.
      if (persistedP && storagePersisted === null) storagePersisted = await persistedP;
      if (store !== s || !storageOpen) return;
      render();
      if (visible && controlsIn === 'col') {
        storageReturnFocus = document.activeElement;
        colUpBtn.focus({ preventScroll: true });
      }
    }
    persistedP?.then((persisted) => {
      if (store !== s || !storageOpen || persisted === storagePersisted) return;
      storagePersisted = persisted;
      render();
    });
    s.measure().then((sizes) => {
      if (store !== s || !storageOpen) return;
      storageSizes = sizes;
      storageFresh.add('sizes');
      render();
    }).catch(() => { });
    if (manifest) {
      s.savedWork(manifest).then((work) => {
        if (store !== s || !storageOpen) return;
        storageWork = work;
        storageFresh.add('work');
        render();
      }).catch(() => { });
    }
    if (isLibrary && storageOthersOpen) measureOthers(s);
    else if (isLibrary) {
      storageInventory = null;
      storageRecoverable = new Map();
    }
  };
  const closeStorage = () => {
    storageOpen = false;
    storageSheet = null;
    render();
    const returnTo = /** @type {?HTMLElement} */ (storageReturnFocus);
    storageReturnFocus = null;
    if (controlsIn === 'col' && returnTo?.isConnected) returnTo.focus({ preventScroll: true });
  };
  surface.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !storageOpen || controlsIn !== 'col') return;
    e.preventDefault();
    closeStorage();
  });

  const deleteAllNotes = async () => {
    if (!store || !manifest || !ingest || storageBusy.has('notes')) return;
    const s = store;
    const queue = ingest;
    const name = s.root.name;
    const work = storageWork ?? await s.savedWork(manifest);
    const docCountText = work.unknown ? '' : `${work.files} document${work.files === 1 ? '' : 's'}`;
    const unsaved = viewer._tabs.filter((t) => ownsTab(t) && t.libraryHash && (t.libraryDirty || viewer._modes.dirty(t) || !!viewer._modes.commitInFlight(t)));
    // Sidecars are deleted from both docs directories, so a directory left in the folder by an interrupted move counts as touching it.
    const touchesFolder = !!s.notesBeside || !!s.otherDocsDir;
    const hasDetails = work.details > 0 || work.detailsFile;
    const previewHashes = await s.savedWorkHashes();
    for (const tab of unsaved) previewHashes.add(/** @type {string} */ (tab.libraryHash));
    const hasOcr = Object.entries(queue.manifest.docs).some(([relPath, e]) => !!e.hash && previewHashes.has(e.hash)
      && (!!e.ocrQueued || queue.recognizing?.hash === e.hash || queue.recognizeLane.some((r) => r.relPath === relPath)));
    const choice = await openStorageConfirm({
      title: 'Delete changes made in this app?',
      name,
      meta: docCountText || 'Count unavailable',
      intro: 'This cannot be undone:',
      items: [
        `Deletes all changes made in this app${docCountText ? ` to ${docCountText}` : ''}, including edits, annotations, and OCR`,
        unsaved.length ? `Discards unsaved changes in ${unsaved.length} open document${unsaved.length === 1 ? '' : 's'}` : '',
        'Reverts those documents to their original PDF files on disk',
      ].filter(Boolean),
      note: `Changes made in this app are not saved into your PDF files. Your original PDF files, including any annotations or text already in them, stay untouched.${hasDetails ? ' Document details are kept.' : ''}${hasOcr ? ' Queued or running text recognition for these documents will be canceled.' : ''}`,
      confirmLabel: 'Delete',
    });
    if (!choice || store !== s || ingest !== queue || storageBusy.has('notes')) return;
    if (touchesFolder && !(await s.ensureWritable())) {
      viewer._showToast(`Couldn't delete — permission to edit ${name} was denied.`);
      return;
    }
    storageBusy.add('notes');
    render();
    try {
      const hashes = await s.savedWorkHashes();
      for (const tab of unsaved) hashes.add(/** @type {string} */ (tab.libraryHash));
      for (const hash of hashes) await quietTabsFor(hash);
      if (store !== s || ingest !== queue) return;
      for (const hash of hashes) {
        await s.deleteSidecar(hash);
        await s.deleteSidecarBackup(hash);
      }
      // Neither call above removes orphaned origin PDFs that no sidecar ever referenced.
      await s.sweepOrigins();
      if (revertUndo && hashes.has(revertUndo.hash)) revertUndo = null;
      let affected = 0;
      for (const [relPath, entry] of Object.entries(queue.manifest.docs)) {
        if (!entry.hash || !hashes.has(entry.hash)) continue;
        affected++;
        if (queue.dropRecognize(relPath)) silentStops.add(relPath);
        await queue.enqueue(relPath, {}, { resetSidecar: true, writeManifest: false });
      }
      for (const hash of hashes) await reloadTabsFor(hash);
      await s.writeManifest(queue.manifest);
      if (store !== s || ingest !== queue) return;
      render();
      if (affected) queue.start();
    } catch (err) {
      if (store === s) reportRootFailure('delete the notes of', name, err);
    } finally {
      storageBusy.delete('notes');
    }
    if (store === s && storageOpen) openStorage();
  };

  const deleteAllDetails = async () => {
    if (!store || !manifest || storageBusy.has('details')) return;
    const s = store;
    const name = s.root.name;
    const n = (storageWork ?? await s.savedWork(manifest)).details;
    const touchesFolder = !!s.notesBeside || !!s.otherDocsDir;
    const choice = await openStorageConfirm({
      title: 'Delete all document details?',
      name,
      meta: n ? `${n} document${n === 1 ? '' : 's'}` : 'Field definitions only',
      intro: 'This cannot be undone:',
      items: [n ? `Deletes all document details entered for ${n} document${n === 1 ? '' : 's'} (titles, authors, tags, and other fields)` : 'Deletes saved detail field definitions'],
      note: 'Your PDF files and any annotations, edits, or OCR on your documents stay untouched.',
      confirmLabel: 'Delete details',
    });
    if (!choice || store !== s) return;
    if (touchesFolder && !(await s.ensureWritable())) {
      viewer._showToast(`Couldn't delete — permission to edit ${name} was denied.`);
      return;
    }
    storageBusy.add('details');
    render();
    try {
      fieldFilters.clear();
      filterAllFolders = false;
      groupField = null;
      foldedGroups.clear();
      await s.deleteDetails();
    } catch (err) {
      if (store === s) reportRootFailure('delete the details of', name, err);
    } finally {
      storageBusy.delete('details');
    }
    if (store === s && storageOpen) openStorage();
  };

  const deleteLibraryData = async () => {
    if (!store || !manifest) return;
    const s = store;
    const name = s.root.name;
    const docs = Object.keys(manifest.docs).length;
    const work = await s.savedWork(manifest);
    const saved = work.files > 0 || work.unknown;
    // A details file holds the folder's fields even while no document is detailed.
    const detailed = work.details > 0 || work.detailsFile;
    const beside = !!s.notesBeside;
    const touchesFolder = beside || !!s.otherDocsDir;
    const losing = saved || detailed || (!beside && !!s.otherDocsDir);
    const plural = (/** @type {number} */ count) => (count === 1 ? '' : 's');
    const items = [];
    if (saved) items.push(`Deletes all changes made in this app${work.unknown ? '' : ` to ${work.files} document${plural(work.files)}`}, including edits, annotations, and OCR`);
    if (detailed) {
      items.push(work.details
        ? `Deletes all document details entered for ${work.details} document${plural(work.details)} (titles, authors, tags, and other fields)`
        : 'Deletes saved detail field definitions');
    }
    if (!beside && s.otherDocsDir) items.push(`Deletes saved work files in ${name}/.scribe`);
    items.push('Clears sort order, search index, covers, and cached previews');
    items.push(`Closes ${name} and removes it from Recent folders`);
    const deleteNote = saved
      ? `Changes made in this app are not saved into your PDF files. Your original PDF files in ${name}, including any annotations or text already in them, stay untouched.`
      : (losing
        ? `Your PDF files in ${name} are not deleted or modified.`
        : `You have no saved document changes or details in this folder. Your PDF files in ${name} are not deleted, and reopening the folder later will re-index them. This cannot be undone.`);
    const choice = await openStorageConfirm({
      title: `Delete library data for ${name}?`,
      name,
      meta: `${docs} document${plural(docs)}`,
      intro: losing ? 'This cannot be undone:' : `This removes ${name} from this app:`,
      items,
      note: deleteNote,
      confirmLabel: 'Delete library data',
    });
    if (!choice || store !== s || !manifest || storageBusy.has('all')) return;
    storageBusy.add('all');
    render();
    // Asked before the folder closes, while the confirmation's click still counts as a user gesture.
    if (touchesFolder && !(await s.ensureWritable())) viewer._showToast(`Permission to edit ${name} was denied, so files in ${name}/.scribe were not deleted.`);
    const handle = s.root;
    discardOnClose = true;
    let closed = false;
    try {
      closed = await closeFolder();
    } finally {
      discardOnClose = false;
      storageBusy.delete('all');
    }
    if (!closed) {
      render();
      return;
    }
    await s.deleteAll();
    await LibraryStore.forgetFolder(handle);
    recentFolders = await LibraryStore.recentFolders();
    publishFolders();
    viewer._showToast(`Deleted library data for ${name}.`);
  };

  const buildStorageSheet = () => {
    const s = /** @type {LibraryStore} */ (store);
    const name = s.root.name;
    const docs = manifest ? Object.keys(manifest.docs).length : 0;
    const sheet = document.createElement('div');
    sheet.className = 'scribe-library-storage';
    if (controlsIn !== 'col') {
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'back';
      back.innerHTML = `${BACK_SVG}<span></span>`;
      /** @type {HTMLElement} */ (back.querySelector('span')).textContent = `Back to ${name}`;
      back.addEventListener('click', closeStorage);
      const heading = document.createElement('h3');
      heading.textContent = 'Library storage';
      sheet.append(back, heading);
    }
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = `Data stored for ${name}. Changes made in this app are stored separately from your original PDF files.`;
    sheet.appendChild(sub);
    /** Slot updaters run on mount and on in-place renders. @type {Array<() => void>} */
    const fills = [];
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    /** @param {string} [kind] */
    const bar = (kind) => {
      const el = document.createElement('span');
      el.className = kind ? `ph ${kind}` : 'ph';
      return el;
    };
    /**
     * Put `text` in `el` unless it shows it already.
     * @param {HTMLElement} el @param {string} text
     * @returns {boolean} Whether the text changed.
     */
    const setText = (el, text) => {
      if (!el.firstElementChild && el.textContent === text) return false;
      el.textContent = text;
      return true;
    };
    /** @param {HTMLElement} el @param {string} [kind] */
    const setBar = (el, kind) => {
      if (!el.firstElementChild?.classList.contains('ph')) el.replaceChildren(bar(kind));
    };
    /**
     * Fade a slot in when the measurement that fills it has just landed.
     * @param {HTMLElement} el @param {'sizes'|'work'|'others'} fact
     */
    const landed = (el, fact) => {
      if (storageFresh.has(fact) && !reduced) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
    };
    /**
     * @param {string} label @param {string} detail @param {(sizes: NonNullable<typeof storageSizes>) => number} bytes @param {string} action @param {() => void} onAct
     * @param {{danger?: boolean, enabled?: (sizes: NonNullable<typeof storageSizes>) => boolean, count?: () => ?string, busy?: () => ?string}} [spec]
     *   `enabled` says whether the action has anything to act on once measured.
     *   `count` gives the line under the label, or null while still counting.
     *   `busy` gives the verb to show in place of the action while it runs, or null.
     */
    const row = (label, detail, bytes, action, onAct, {
      danger = false, enabled = (x) => bytes(x) > 0, count, busy,
    } = {}) => {
      const el = document.createElement('div');
      el.className = count ? 'row meta' : 'row';
      const text = document.createElement('div');
      const l = document.createElement('div');
      l.className = 'l';
      l.textContent = label;
      text.appendChild(l);
      const m = document.createElement('div');
      m.className = 'm';
      if (count) text.appendChild(m);
      const d = document.createElement('div');
      d.className = 'd';
      d.textContent = detail;
      text.appendChild(d);
      const size = document.createElement('div');
      size.className = 'sz';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = danger ? 'act danger' : 'act';
      btn.textContent = action;
      btn.addEventListener('click', onAct);
      el.append(text, size, btn);
      sheet.appendChild(el);
      fills.push(() => {
        const verb = busy?.() ?? null;
        const sizes = storageSizes;
        if (sizes && !verb) {
          if (setText(size, fmtBytes(bytes(sizes)))) landed(size, 'sizes');
        } else setBar(size);
        btn.disabled = !!verb || !sizes || !enabled(sizes);
        setText(btn, verb ?? action);
        if (!count) return;
        const c = count();
        if (c === null) setBar(m, 'count');
        else if (setText(m, c)) landed(m, 'work');
      });
    };
    const previewsDetail = 'Cached page images, recreated as you open and scroll documents.';
    row('Page previews', previewsDetail, (x) => x.previews, 'Clear', async () => {
      if (storageBusy.has('previews')) return;
      storageBusy.add('previews');
      render();
      try {
        await sessions.clearPreviews(s);
        storageSizes = await s.measure();
      } catch (err) {
        if (store === s) reportRootFailure('clear the previews of', name, err);
      } finally {
        storageBusy.delete('previews');
      }
      if (store === s && storageOpen) render();
    }, { busy: () => (storageBusy.has('previews') ? 'Clearing' : null) });
    const indexDetail = 'Full-text search index, extracted text, first-page covers, and document list.';
    const indexCount = () => {
      if (!manifest) return 'No documents';
      if (storageBusy.has('index')) return indexCounts.total ? `Rebuilding · ${indexCounts.done} of ${indexCounts.total}` : 'Rebuilding';
      const n = Object.values(manifest.docs).filter((e) => e.status === 'indexed').length;
      return n ? `${n} document${n === 1 ? '' : 's'}` : 'No documents';
    };
    // The row's size counts the manifest too, which is there in a folder with nothing to rebuild.
    row('Search index and covers', indexDetail, (x) => x.index, 'Rebuild', async () => {
      if (!manifest || storageBusy.has('index')) return;
      const presentDocs = Object.values(manifest.docs).filter((e) => e.status !== 'missing').length;
      const choice = await openStorageConfirm({
        title: 'Rebuild search index and covers?',
        name,
        meta: `${presentDocs} document${presentDocs === 1 ? '' : 's'}`,
        intro: `Clears the search index and re-indexes the documents in ${name}, regenerating extracted text and first-page covers.`,
        items: [],
        note: 'Search results will be incomplete until indexing finishes, and files removed or modified outside the app will drop out of search. Saved work is kept.',
        confirmLabel: 'Rebuild',
        danger: false,
      });
      if (!choice || store !== s || storageBusy.has('index')) return;
      storageBusy.add('index');
      indexCounts = { done: 0, total: 0 };
      render();
      if (!(await rebuildIndex())) {
        storageBusy.delete('index');
        if (store === s && storageOpen) render();
      }
    }, { enabled: (x) => docs > 0 || x.searchAndCovers > 0, count: indexCount, busy: () => (storageBusy.has('index') ? 'Rebuilding' : null) });
    const notesCount = () => {
      if (!manifest) return 'No documents';
      if (!storageWork) return null;
      if (storageWork.unknown) return 'Not counted';
      return storageWork.files ? `${storageWork.files} document${storageWork.files === 1 ? '' : 's'}` : 'No documents';
    };
    const detailsCount = () => {
      if (!manifest) return 'No documents';
      if (!storageWork) return null;
      const n = storageWork.details;
      if (n) return `${n} document${n === 1 ? '' : 's'}`;
      return storageWork.detailsFile ? 'Field definitions only' : 'No documents';
    };
    const notesDetail = 'Annotations, signatures, redactions, text and page edits, forms, bookmarks, assistant chats, and OCR made in this app.';
    row('Annotations, edits, and recognized text', notesDetail, (x) => x.notes, 'Delete', deleteAllNotes, {
      danger: true, count: notesCount, busy: () => (storageBusy.has('notes') ? 'Deleting' : null),
    });
    row('Document details', 'Titles, authors, dates, types, publications, tags, and custom fields.', (x) => x.details, 'Delete', deleteAllDetails, {
      danger: true, count: detailsCount, busy: () => (storageBusy.has('details') ? 'Deleting' : null),
    });
    const pickerWindow = /** @type {{showDirectoryPicker: (options: {mode: 'read'|'readwrite'}) => Promise<FileSystemDirectoryHandle>}} */ (/** @type {unknown} */ (window));
    /**
     * Copy saved work into a folder the user picks, and report it.
     * @param {(dest: FileSystemDirectoryHandle) => Promise<number>} run - Writes the files and resolves with how many.
     */
    const exportTo = async (run) => {
      const dest = await pickerWindow.showDirectoryPicker({ mode: 'readwrite' }).catch(() => null);
      if (!dest) return;
      try {
        const n = await run(dest);
        viewer._showToast(`Exported ${n} file${n === 1 ? '' : 's'} of saved work to ${dest.name}.`);
      } catch (err) {
        viewer._showToast(`Couldn't export the saved work — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the files could not be written'}.`);
      }
    };
    if (isLibrary) {
      const files = document.createElement('div');
      files.className = 'row';
      const text = document.createElement('div');
      const l = document.createElement('div');
      l.className = 'l';
      l.textContent = 'Export or import saved work';
      const d = document.createElement('div');
      d.className = 'd';
      d.textContent = 'Export saves annotations, edits, recognized text, and document details to a folder you choose. Import restores them for matching documents without overwriting existing work.';
      text.append(l, d);
      const acts = document.createElement('div');
      acts.className = 'acts';
      const exp = document.createElement('button');
      exp.type = 'button';
      exp.className = 'act';
      exp.textContent = 'Export…';
      exp.addEventListener('click', () => exportTo((dest) => s.exportNotes(dest)));
      fills.push(() => { exp.disabled = !(storageSizes && storageSizes.notes + storageSizes.details > 0); });
      const imp = document.createElement('button');
      imp.type = 'button';
      imp.className = 'act';
      imp.textContent = 'Import…';
      imp.disabled = docs === 0;
      imp.addEventListener('click', async () => {
        const src = await pickerWindow.showDirectoryPicker({ mode: 'read' }).catch(() => null);
        if (!src || store !== s) return;
        try {
          const n = await takeSavedWork(handleDocs(src), false);
          if (!n.cancelled) {
            viewer._showToast(n.notes || n.details ? `Imported ${takenText(n.notes, n.details)}.`
              : `Nothing to import — ${src.name} had no saved work or details needed by documents in ${name}.`);
          }
        } catch (err) {
          viewer._showToast(`Couldn't import the saved work — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the files could not be read'}.`);
        }
        if (store === s && storageOpen) openStorage();
      });
      acts.append(exp, imp);
      const size = document.createElement('div');
      size.className = 'sz';
      files.append(text, size, acts);
      sheet.appendChild(files);
    }
    const loc = document.createElement('div');
    loc.className = 'loc';
    const lt = document.createElement('div');
    lt.className = 'lt';
    lt.textContent = 'Where saved work is stored';
    loc.appendChild(lt);
    const radioName = `scribe-library-notes-${instanceId}`;
    const current = s.notesBeside ? 'beside' : 'app';
    /** @type {HTMLInputElement[]} */
    const radios = [];
    /**
     * @param {'app'|'beside'} value @param {string} label @param {string} detail
     * @returns {HTMLElement} The detail line.
     */
    const option = (value, label, detail) => {
      const el = document.createElement('label');
      el.className = 'opt';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = radioName;
      input.value = value;
      input.checked = value === current;
      const text = document.createElement('span');
      const ol = document.createElement('div');
      ol.className = 'ol';
      ol.textContent = label;
      const od = document.createElement('div');
      od.className = 'od';
      od.textContent = detail;
      text.append(ol, od);
      el.append(input, text);
      radios.push(input);
      loc.appendChild(el);
      return od;
    };
    const appDetail = option('app', 'In this app', '');
    fills.push(() => {
      let text = `Stored in this app's data folder on your computer. Saving writes nothing to ${name}.`;
      if (!shell) {
        text = `Stored in browser storage for this site. Saving writes nothing to ${name}.`;
        if (storagePersisted === true) text += ' Kept until you clear site data.';
        else if (storagePersisted === false) text += ' The browser may clear this storage if disk space runs low, or when a private window closes.';
      }
      setText(appDetail, text);
    });
    option('beside', 'Beside the documents', `Stored in a .scribe folder inside ${name}, so saved work travels with the folder. Caches, covers, and sort order stay in this app.${shell ? '' : ' Requires browser permission to edit the folder.'}`);
    const mv = document.createElement('div');
    mv.className = 'mv';
    mv.hidden = true;
    const mvText = document.createElement('span');
    const mvCancel = document.createElement('button');
    mvCancel.type = 'button';
    mvCancel.className = 'act';
    mvCancel.textContent = 'Cancel';
    const mvGo = document.createElement('button');
    mvGo.type = 'button';
    mvGo.className = 'act primary';
    mvGo.textContent = 'Move';
    mv.append(mvText, mvCancel, mvGo);
    loc.appendChild(mv);
    const chosen = () => (radios.find((r) => r.checked)?.value === 'beside' ? 'beside' : 'app');
    const moveText = () => {
      const size = storageSizes ? `${fmtBytes(storageSizes.notes + storageSizes.details)} of ` : '';
      return chosen() === 'beside'
        ? `Move ${size}saved work into ${name}/.scribe?`
        : `Move ${size}saved work into this app and remove it from ${name}/.scribe?`;
    };
    fills.push(() => { if (!mv.hidden) setText(mvText, moveText()); });
    const resetChoice = () => {
      for (const r of radios) r.checked = r.value === current;
      mv.hidden = true;
    };
    for (const r of radios) {
      r.addEventListener('change', () => {
        if (chosen() === current) {
          mv.hidden = true;
          return;
        }
        mvText.textContent = moveText();
        mv.hidden = false;
      });
    }
    mvCancel.addEventListener('click', resetChoice);
    mvGo.addEventListener('click', async () => {
      const beside = chosen() === 'beside';
      // Moving out removes the files inside the folder, so both directions write into it.
      if ((beside || s.notesBeside) && !(await s.ensureWritable())) {
        viewer._showToast(`Couldn't move saved work — permission to edit ${name} was denied.`);
        resetChoice();
        return;
      }
      mvGo.disabled = true;
      try {
        await s.setNotesBeside(beside);
        sessions.reset();
      } catch (err) {
        viewer._showToast(`Couldn't move saved work — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the files could not be moved'}.`);
      }
      storageSheet = null;
      storageSizes = await s.measure();
      if (store === s && storageOpen) render();
    });
    const foot = document.createElement('div');
    foot.className = 'foot';
    const tot = document.createElement('span');
    tot.className = 'tot';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'act danger';
    del.textContent = 'Delete library data';
    del.addEventListener('click', deleteLibraryData);
    foot.append(tot, del);
    fills.push(() => {
      if (storageSizes) {
        if (setText(tot, `${fmtBytes(storageSizes.previews + storageSizes.index + storageSizes.notes + storageSizes.details)} total`)) landed(tot, 'sizes');
      } else setBar(tot, 'total');
      del.disabled = !storageSizes || storageBusy.has('all');
    });
    const inv = document.createElement('div');
    inv.className = 'inv';
    const it = document.createElement('button');
    it.type = 'button';
    it.className = 'lt disc';
    it.innerHTML = `<span class="chev">${slotIcon('chevron12')}</span><span class="lbl"></span><span class="n"></span>`;
    /** @type {HTMLElement} */ (it.querySelector('.lbl')).textContent = 'Data for other folders';
    const invCount = /** @type {HTMLElement} */ (it.querySelector('.n'));
    const rows = document.createElement('div');
    rows.className = 'rows';
    it.addEventListener('click', () => {
      storageOthersOpen = !storageOthersOpen;
      render();
      if (storageOthersOpen && !storageInventory) measureOthers(s);
    });
    inv.append(it, rows);
    /** What the rows were last built for. */
    let rowsFor = { inv: /** @type {unknown} */ (undefined), open: false, remembered: -1 };
    fills.push(() => {
      const remembered = recentFolders.filter((r) => r.id && r.id !== s.id && typeof r.notesBeside === 'boolean');
      if (it.getAttribute('aria-expanded') !== String(storageOthersOpen)) it.setAttribute('aria-expanded', String(storageOthersOpen));
      setText(invCount, String(storageInventory ? storageInventory.length : remembered.length));
      // Rows are rebuilt only when what they show changes, so a button in them keeps focus through other fills.
      if (rowsFor.inv === storageInventory && rowsFor.open === storageOthersOpen && rowsFor.remembered === remembered.length) return;
      rowsFor = { inv: storageInventory, open: storageOthersOpen, remembered: remembered.length };
      rows.replaceChildren();
      if (!storageOthersOpen) return;
      if (!storageInventory) {
        remembered.forEach((r) => {
          const el = document.createElement('div');
          el.className = 'row';
          const text = document.createElement('div');
          const l = document.createElement('div');
          l.className = 'l';
          l.textContent = r.handle.name;
          const d = document.createElement('div');
          d.className = 'd';
          d.appendChild(bar('wide'));
          text.append(l, d);
          const size = document.createElement('div');
          size.className = 'sz';
          size.appendChild(bar());
          const acts = document.createElement('div');
          acts.className = 'acts';
          const forget = document.createElement('button');
          forget.type = 'button';
          forget.className = 'act danger';
          forget.textContent = 'Forget';
          forget.disabled = true;
          acts.appendChild(forget);
          el.append(text, size, acts);
          rows.appendChild(el);
        });
        return;
      }
      if (!storageInventory.length) {
        const none = document.createElement('div');
        none.className = 'd';
        none.textContent = 'No other folders';
        rows.appendChild(none);
        return;
      }
      storageInventory.forEach((item) => {
        const el = document.createElement('div');
        const text = document.createElement('div');
        const l = document.createElement('div');
        l.className = 'l';
        l.textContent = item.name ?? `Unknown folder (${item.id.slice(0, 8)})`;
        text.appendChild(l);
        const facts = folderFacts(item);
        el.className = facts ? 'row meta' : 'row';
        if (facts) {
          const m = document.createElement('div');
          m.className = 'm';
          m.textContent = facts;
          text.appendChild(m);
        }
        const d = document.createElement('div');
        d.className = 'd';
        const {
          hasWork, hasDetails, savedText, detailsText,
        } = workText(item);
        const state = !item.handle ? 'No longer connected' : !item.available ? 'Folder not found' : !item.listed ? 'Not in the Recent list' : '';
        let stakes;
        if (hasWork || hasDetails) {
          const kept = [hasWork ? savedText : '', hasDetails ? detailsText : ''].filter(Boolean).join(' and ');
          stakes = `${kept.charAt(0).toUpperCase()}${kept.slice(1)} in this app${item.notesBeside ? ' · other saved work is in the folder' : ''}`;
        } else if (item.notesBeside) {
          stakes = 'Index and previews only · saved work is in the folder';
        } else {
          stakes = 'Index and previews only · no saved work';
        }
        d.textContent = [state, stakes].filter(Boolean).join(' · ');
        text.appendChild(d);
        const size = document.createElement('div');
        size.className = 'sz';
        size.textContent = fmtBytes(item.sizes.previews + item.sizes.index + item.sizes.notes + item.sizes.details);
        const acts = document.createElement('div');
        acts.className = 'acts';
        if (!item.available) {
          const locate = document.createElement('button');
          locate.type = 'button';
          locate.className = 'act';
          locate.textContent = 'Locate…';
          locate.addEventListener('click', async () => {
            if (!(await locateFolder(item)) || store !== s || !storageOpen) return;
            storageInventory = null;
            storageRecoverable = new Map();
            render();
            measureOthers(s);
          });
          acts.appendChild(locate);
        }
        if (hasWork || hasDetails) {
          const exp = document.createElement('button');
          exp.type = 'button';
          exp.className = 'act';
          exp.textContent = 'Export…';
          exp.addEventListener('click', () => exportTo((dest) => LibraryStore.exportNotes(item.id, dest)));
          acts.appendChild(exp);
        }
        const recoverable = storageRecoverable.get(item.id);
        if (recoverable && (recoverable.n || recoverable.details)) {
          const rec = document.createElement('button');
          rec.type = 'button';
          rec.className = 'act';
          rec.textContent = 'Recover';
          rec.addEventListener('click', async () => {
            const who = item.name ?? 'this folder';
            const ok = await openStorageConfirm({
              title: `Recover saved work from ${who}?`,
              name,
              meta: `Matching documents found in saved data for ${item.name ? `“${item.name}”` : 'that folder'}`,
              intro: `Move matching saved work to ${name}:`,
              items: [
                recoverable.n ? `Changes made in this app to ${recoverable.n} document${recoverable.n === 1 ? '' : 's'}, including edits, annotations, and OCR` : '',
                recoverable.details ? `Document details for ${recoverable.details} document${recoverable.details === 1 ? '' : 's'} (titles, authors, tags, and other fields)` : '',
              ].filter(Boolean),
              note: `Existing values in ${name} are not overwritten, and recovered records are removed from the saved data for ${who}.`,
              confirmLabel: 'Recover',
              danger: false,
            });
            const { from } = ok && store === s ? await recoverableFrom(s, item) : { from: null };
            if (!from) return;
            const n = await takeSavedWork(from, true);
            if (!n.cancelled) viewer._showToast(`Recovered ${takenText(n.notes, n.details)}.`);
            if (store === s && storageOpen) openStorage();
          });
          acts.appendChild(rec);
        }
        const forget = document.createElement('button');
        forget.type = 'button';
        forget.className = 'act danger';
        forget.textContent = item.handle ? 'Forget' : 'Delete';
        forget.addEventListener('click', async () => {
          if (!(await forgetFolderData(item)) || store !== s || !storageOpen) return;
          storageInventory = storageInventory?.filter((other) => other.id !== item.id) ?? null;
          render();
        });
        acts.appendChild(forget);
        el.append(text, size, acts);
        rows.appendChild(el);
      });
      landed(rows, 'others');
    });
    sheet.append(loc, foot, isLibrary ? inv : document.createDocumentFragment());
    const fill = () => {
      for (const f of fills) f();
      storageFresh.clear();
    };
    storageSheet = { el: sheet, store: s, fill };
    fill();
    return sheet;
  };

  /**
   * @param {string} relPath
   */
  const openRevertDialog = (relPath) => {
    const entry = manifest?.docs[relPath];
    if (!store || !entry || !entry.hash) return;
    confirmClose?.();
    const scrim = document.createElement('div');
    scrim.className = 'scribe-library-confirm-scrim';
    const dlg = document.createElement('div');
    dlg.className = 'scribe-library-confirm';
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    const ttl = document.createElement('div');
    ttl.className = 'ttl';
    ttl.id = 'scribe-library-confirm-title';
    ttl.textContent = 'Revert to original?';
    dlg.setAttribute('aria-labelledby', ttl.id);
    const id = document.createElement('div');
    id.className = 'id';
    const img = document.createElement('img');
    img.alt = '';
    setThumbSrc(img, entry);
    const idText = document.createElement('div');
    const n = document.createElement('div');
    n.className = 'n';
    n.textContent = titleOf(relPath);
    const m = document.createElement('div');
    m.className = 'm';
    /** @param {number} ts */
    const fmt = (ts) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    const bits = [];
    if (entry.pageCount) bits.push(`${entry.pageCount} page${entry.pageCount === 1 ? '' : 's'}`);
    if (entry.added) bits.push(`added ${fmt(entry.added)}`);
    if (entry.editedAt) bits.push(`last edited ${fmt(entry.editedAt)}`);
    m.textContent = bits.join(' · ');
    idText.append(n, m);
    id.append(img, idText);
    const bodyText = document.createElement('div');
    bodyText.textContent = 'This puts the document back to the file as it was imported. Everything added since is discarded:';
    const list = document.createElement('ul');
    /** @param {string} text */
    const li = (text) => {
      const el = document.createElement('li');
      el.textContent = text;
      list.appendChild(el);
      return el;
    };
    if (entry.recognizedAt) li(`Recognized text (recognition ran ${fmt(entry.recognizedAt)})`);
    const countLine = li('Counting annotations…');
    li('Text edits, page changes, form entries, and bookmarks');
    const note = document.createElement('div');
    note.className = 'note';
    const recog = activeRun?.path === relPath ? ' Its text recognition under way will be discarded.' : entry.ocrQueued ? ' Its queued text recognition will be dropped.' : '';
    note.textContent = `The PDF file in your folder is not changed. You can undo this right afterward.${recog}`;
    const foot = document.createElement('div');
    foot.className = 'foot';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'danger';
    confirm.textContent = 'Revert document';
    foot.append(cancel, confirm);
    dlg.append(ttl, id, bodyText, list, note, foot);
    scrim.appendChild(dlg);
    surface.appendChild(scrim);
    confirmScrim = scrim;
    let token = 0;
    const close = () => {
      token++;
      scrim.remove();
      document.removeEventListener('keydown', onKey, true);
      if (confirmScrim === scrim) {
        confirmScrim = null;
        confirmClose = null;
      }
    };
    confirmClose = close;
    /** @param {KeyboardEvent} e */
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        (document.activeElement === cancel ? confirm : cancel).focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    scrim.addEventListener('pointerdown', (e) => {
      if (e.target === scrim) close();
    });
    cancel.addEventListener('click', close);
    confirm.addEventListener('click', () => {
      close();
      runRevert(relPath);
    });
    cancel.focus();

    const myToken = token;
    const hash = entry.hash;
    const openTabDoc = viewer._tabs.find((tab) => tab.libraryHash === hash && ownsTab(tab))?.doc;
    const docPromise = openTabDoc ? Promise.resolve(openTabDoc)
      : sessions.liveDocOrLoad(hash, () => openLibraryDoc(/** @type {LibraryStore} */(store), relPath, entry, {
        deferText: true, skipFontOpt: true, pdfWorkerN: 1, sessions,
      }));
    docPromise.then((doc) => {
      if (myToken !== token) return;
      // A text markup or redaction is stored as one row per word or quad, all sharing a groupId, so it counts once per group.
      const seenGroups = new Set();
      let count = 0;
      (/** @type {any} */ (doc).annotations?.pages || []).forEach((/** @type {any[]} */ pg, /** @type {number} */ i) => {
        for (const a of pg || []) {
          const kind = a.type || 'highlight';
          if (kind !== 'redact' && !TEXT_MARKUP_ANNOT_TYPES.has(kind)) {
            count++;
            continue;
          }
          const key = a.groupId ? `${i}|${kind}|${a.groupId}` : `${i}|${kind}|bbox:${a.bbox?.left}:${a.bbox?.top}:${a.bbox?.right}:${a.bbox?.bottom}`;
          if (seenGroups.has(key)) continue;
          seenGroups.add(key);
          count++;
        }
      });
      if (count > 0) countLine.textContent = `${count} annotation${count === 1 ? '' : 's'} (highlights, notes, shapes, redactions)`;
      else countLine.remove();
    }).catch(() => {
      if (myToken === token) countLine.remove();
    });
  };

  // --- Subsystems ---------------------------------------------------------

  const loads = createDocLoads({
    sessions,
    engine,
    getStore: () => store,
  });

  /**
   * Reset content search state, timers, tab selection, and folder scope.
   * Leaves the search input text unchanged.
   */
  const endSearch = () => {
    clearTimeout(contentSearch.slowTimer);
    clearTimeout(contentSearch.pauseTimer);
    Object.assign(contentSearch, {
      sent: null, wanted: null, query: '', reachKey: '', response: null, tiers: null, error: null, held: null, forced: null, paused: false, slow: false, allowed: null,
    });
    contentSearch.countChars.clear();
    contentSearch.version++;
    searchTab = 'all';
    searchAllFolders = true;
    searchAnswer = null;
  };
  /**
   * Clear the search field and reset search state to return to the browse view.
   * @param {{render?: boolean}} [options] - Pass `render: false` when the caller re-renders itself.
   */
  const clearSearch = ({ render: doRender = true } = {}) => {
    endSearch();
    filterText = '';
    searchInput.value = '';
    searchField.classList.remove('has-text');
    syncClearTitle();
    if (doRender) render();
  };
  const results = createResultsView({
    host: () => body,
    sessions,
    loads,
    getStore: () => store,
    getManifest: () => manifest,
    getAnswer: () => searchAnswer,
    getAllowed: () => narrowedPaths(),
    getCurrentDir: () => currentDir,
    rootName: () => store?.root.name ?? opts.name,
    folderGlyph: FOLDER_SVG,
    getEngine: () => engine,
    ring: (row, relPath, entry) => syncDocRing(row, relPath, entry),
    openDir: (dirPath) => openDir(dirPath),
    syncBar: () => syncSubBar(),
    indexing: () => !!ingest && (!!ingest.walking || !!ingest.walkAfter || ingest.indexing()),
    pausedUnindexed: () => {
      if (!ingest?.bulkPaused || !manifest) return 0;
      const allowed = narrowedPaths();
      let n = 0;
      for (const [p, e] of Object.entries(manifest.docs)) if (e.status === 'pending' && (!allowed || allowed.has(p))) n += 1;
      return n;
    },
    resumeIndexing: () => resumeIndexing(),
    unsearchable: () => {
      const allowed = narrowedPaths();
      const paths = Object.keys(manifest?.docs ?? {}).filter((p) => recognizable(p) && (!allowed || allowed.has(p)));
      return { paths, ...countRecognizePages(paths), running: !!ingest?.inFlight.some((t) => t.kind === 'recognize') };
    },
    recognize: (paths) => { queueRecognize(paths); },
    openEntry: (relPath, entry, where, keep) => (keep
      ? openEntry(relPath, entry, { ...where, group: where.group ?? targetGroup() })
      : previewEntry(relPath, entry, where)),
    openCardMenu,
    focusField: () => {
      focusSearch();
      searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length);
    },
  });
  /** Show the sub-search bar's tabs, counts and reach for the search, or hide it. */
  const syncSubBar = () => {
    if (!searching()) {
      subBar.hidden = true;
      subBar.classList.remove('busy');
      if (reachWrap.parentElement === subBar) reachWrap.remove();
      return;
    }
    subBar.hidden = false;
    const text = filterText.trim();
    for (const [tab, button] of Object.entries(tabButtons)) button.setAttribute('aria-pressed', String(tab === searchTab));
    const names = lastListed.listedDirs.length + lastListed.docs.length + lastListed.listedOthers.length;
    namesCount.textContent = countFormat.format(names);
    namesPad.textContent = '8'.repeat(countFormat.format(Math.max(lastListed.namesAll, lastListed.namesHere, 1)).length);
    tabButtons.names.classList.toggle('zero', !names && searchTab !== 'names');
    const gated = !wantContent(text);
    const c = results.counts();
    const shown = c ? (c.bounded ? `${countFormat.format(c.bound)}+` : countFormat.format(c.total)) : '';
    if (gated) {
      const key = document.createElement('kbd');
      key.textContent = '↵';
      contentsCount.replaceChildren(key);
    } else contentsCount.textContent = shown;
    if (shown) contentSearch.countChars.set(`${text}|${reachAll() ? 1 : 0}`, shown.length);
    contentsPad.textContent = '8'.repeat(Math.max(contentSearch.countChars.get(`${text}|0`) ?? 0, contentSearch.countChars.get(`${text}|1`) ?? 0, form === 'column' ? 1 : 4));
    tabButtons.contents.classList.toggle('zero', !gated && !!c && c.settled && !c.total && searchTab !== 'contents');
    if (currentDir) {
      if (reachWrap.parentElement !== subBar) subBar.insertBefore(reachWrap, subHair);
      syncReach('Searching', 'search');
    } else if (reachWrap.parentElement === subBar) reachWrap.remove();
    const settledNow = contentSearch.query === text && !contentSearch.sent && (!!contentSearch.error || contentSearch.tiers !== undefined);
    if (settledNow || gated) contentSearch.slow = false;
    subBar.classList.toggle('busy', contentSearch.slow);
    fitSubBar();
  };
  /** Fit the search sub-bar onto one row. */
  const fitSubBar = () => {
    if (subBar.hidden) return;
    subBar.classList.remove('tight', 'no-counts');
    if (reachWrap.parentElement === subBar) reachWrap.classList.remove('icon-only');
    const need = () => {
      const style = getComputedStyle(subBar);
      let w = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      let n = 0;
      for (const el of subBar.children) {
        if (el === subHair) continue;
        w += el.getBoundingClientRect().width;
        n++;
      }
      return w + Math.max(0, n - 1) * parseFloat(style.columnGap);
    };
    if (need() <= subBar.clientWidth) return;
    subBar.classList.add('tight');
    if (need() <= subBar.clientWidth) return;
    if (reachWrap.parentElement === subBar) {
      reachWrap.classList.add('icon-only');
      if (need() <= subBar.clientWidth) return;
    }
    subBar.classList.add('no-counts');
  };
  subTabs.addEventListener('click', (e) => {
    const button = e.target instanceof Element ? e.target.closest('.tab') : null;
    if (!(button instanceof HTMLElement)) return;
    const tab = /** @type {'all' | 'names' | 'contents'} */ (button.dataset.tab);
    const text = filterText.trim();
    if (tab === 'contents' && !wantContent(text)) {
      contentSearch.forced = text;
      requestContent(text);
    }
    searchTab = tab;
    render();
  });

  const drag = createDragReorder({
    viewer,
    surface,
    body,
    selectedPaths,
    getManifest: () => manifest,
    saveManifestSoon,
    render,
    openCardMenu,
    dragAllowed: () => !readOnly && !filterText.trim() && !fieldFiltersOn() && !groupField && !fsOpBusy,
    reorderAllowed: () => sortMode === 'custom' && viewMode === 'grid',
    previewFolder,
    unpreviewFolder: (elem, dirPath) => (elem.classList.contains('scribe-library-card') ? updateFolderCard : updateFolderRow)(elem, dirPath),
    markOwnFolder,
    startLanding,
    moveItems,
    foldFor: (dirPath, mini) => buildFold(dirStatsOf(dirPath).covers, mini),
    finishLanding,
    thumbFor: (img, relPath) => {
      const entry = manifest?.docs[relPath];
      if (entry) setThumbSrc(img, entry);
    },
    selectOnly: (relPath) => {
      selectedPaths.clear();
      selectedPaths.add(relPath);
      selAnchor = relPath;
      syncSelectionUI();
    },
    slotOf: (relPath, host = null) => {
      for (const band of bands) {
        const name = band.host.dataset.band;
        if (host ? band.host !== host : (name !== 'folders-grid' && name !== 'main-grid' && name !== 'rows')) continue;
        if (!band.cols) continue;
        const at = band.items.findIndex((item) => band.pathOf(item) === relPath);
        if (at < 0) continue;
        const hr = band.host.getBoundingClientRect();
        const left = hr.left + band.left0 + (at % band.cols) * band.colPitch;
        const top = hr.top + (band.tops ? band.tops[at] : Math.floor(at / band.cols) * band.pitch);
        // Offsets and sizes mirror the CSS for row left padding, card border and thumbnail ratio, and folder fold size and padding.
        if (band.tops) return new DOMRect(left + 8, top, band.itemW - 8, band.tops[at + 1] - band.tops[at]);
        if (!relPath.endsWith('/')) return new DOMRect(left + 1, top + 1, band.itemW - 2, ((band.itemW - 2) * 4) / 3);
        const foldW = form === 'column' ? Math.min(150, band.itemW - 14) : 150;
        return new DOMRect(left + 1 + (band.itemW - 2 - foldW) / 2, top + 1 + (form === 'column' ? 8 : 11), foldW, (foldW * 68) / 150);
      }
      return null;
    },
    foreignDrop: (phase, x, y, carried, ghost) => {
      if (carried.length !== 1 || carried[0].endsWith('/') || !viewer._cardDragTarget) return false;
      const relPath = carried[0];
      const entry = manifest?.docs[relPath];
      // Matched as `openEntry` matches, so the target is offered for the tab the drop would act on.
      /** @param {ViewerTab} tb */
      const isTab = (tb) => ownsTab(tb) && (tb.libraryRelPath === relPath || (!!entry?.hash && tb.libraryHash === entry.hash));
      const open = viewer._tabs.find(isTab);
      const t = viewer._cardDragTarget(phase, x, y, titleOf(relPath), open ?? null);
      if (t && open && viewer._viewerShowing(open.doc) === (t.group === 1 ? viewer._rightGroup?.viewer : viewer.scribe)) {
        viewer._hideDropTarget();
        return false;
      }
      if (phase === 'drop' && t) {
        if (!entry) return true;
        const pageImg = ghost && !ghost.classList.contains('chip') ? /** @type {?HTMLElement} */ ([...ghost.querySelectorAll('.scribe-ghost-card :is(canvas, img)')].pop() ?? null) : null;
        const targetViewer = t.group === 1 ? (viewer._rightGroup?.viewer ?? null) : viewer.scribe;
        const leftOn = open ? (viewer._viewerShowing(open.doc)?.state.cp.n ?? open.lastPage) : 0;
        const landing = ghost ? landCard(pageImg, targetViewer, viewer.pdfViewerElem, !targetViewer && leftOn > 0 ? t.rect : null) : null;
        openEntry(relPath, entry, { group: t.group, move: true }).then(() => {
          const tab = viewer._tabs.find(isTab);
          const shown = tab ? viewer._viewerShowing(tab.doc) : null;
          if (shown) landing?.arrive(shown);
          else landing?.cancel();
        }).catch(() => landing?.cancel());
        return true;
      }
      return !!t;
    },
  });

  // --- Ingest wiring ------------------------------------------------------

  /** @type {Awaited<ReturnType<typeof LibraryStore.recentFolders>>} */
  let recentFolders = [];
  /**
   * Take a folder off the Recent list while keeping its stored data.
   * @param {FileSystemDirectoryHandle} h
   */
  const hideFolder = async (h) => {
    const rec = await LibraryStore.recordFor(h);
    if (!rec) return;
    if (!rec.id) await LibraryStore.forgetFolder(h);
    else await LibraryStore.updateRecord(h, { listed: false });
  };
  const publishFolders = () => {
    if (!isLibrary) return;
    // A folder open in another window heads the list, so the way to that window is always in sight.
    const held = (/** @type {typeof recentFolders[number]} */ r) => Number(!!r.id && viewer._foldersOpenElsewhere.includes(r.id));
    const ordered = [...recentFolders].sort((a, b) => held(b) - held(a));
    viewer._recents.setFolders(ordered.map((r) => ({
      kind: 'folder',
      id: r.id ?? '',
      label: r.handle.name,
      dir: folderDirs.get(r.id ?? '') ?? '',
      open: () => openRecentFolder(r.handle),
      remove: async () => {
        await hideFolder(r.handle);
        recentFolders = await LibraryStore.recentFolders();
        publishFolders();
      },
    })), async () => {
      for (const r of await LibraryStore.recentRecords()) if (r.listed !== false) await hideFolder(r.handle);
      recentFolders = await LibraryStore.recentFolders();
      publishFolders();
    });
  };
  let recentFocusIndex = -1;
  /** @type {?Promise<void>} */
  let recentExit = null;
  let renderAfterExit = false;
  /**
   * Take a removed row out of the list.
   * @param {HTMLElement} row
   * @returns {Promise<void>}
   */
  const exitRecentRow = (row) => new Promise((resolve) => {
    // The last row takes the whole section with it, heading and divider included, in the one motion.
    const section = /** @type {?HTMLElement} */ (row.closest('.scribe-library-recent'));
    const target = section && section.querySelectorAll('.r:not(.leaving)').length === 1 ? section : row;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.remove();
      resolve();
      return;
    }
    target.classList.add('leaving');
    window.setTimeout(() => {
      target.style.height = `${target.getBoundingClientRect().height}px`;
      target.getBoundingClientRect();
      target.classList.add('closing');
      const done = () => {
        target.removeEventListener('transitionend', onEnd);
        target.remove();
        resolve();
      };
      /** @param {TransitionEvent} e */
      const onEnd = (e) => { if (e.target === target && e.propertyName === 'height') done(); };
      target.addEventListener('transitionend', onEnd);
      // A transition that never ends, as in a hidden window, must not hold the list.
      window.setTimeout(() => { if (target.isConnected) done(); }, 400);
    }, 120);
  });

  /** Each root folder's parent directory, keyed by the folder's id, as the desktop shell reports it. @type {Map<string, string>} */
  const folderDirs = new Map();
  /** The copies the Just added row lists, newest first, each with the name of the directory it came from. @type {Array<{relPath: string, from: string}>} */
  let justAdded = [];

  /** @type {?number} Trailing debounce for redraws during bulk indexing. */
  let ingestRenderTimer = null;

  /** Update mounted items and ancestor folders for `changedPaths` in place, falling back to `render()` when list membership or order changed. */
  const drawChanged = () => {
    if (renameEditing || drag.deferRender()) return;
    const paths = [...changedPaths];
    changedPaths.clear();
    if (!visible || searching() || !manifest || !paths.length) return;
    // The sheet draws no document, and closing it draws the list afresh.
    if (storageOpen) return;
    let whole = Object.keys(manifest.docs).length !== lastListed.entries
      || new Set(manifest.dirs ?? []).size !== lastListed.dirs || (manifest.others?.length ?? 0) !== lastListed.others;
    if (!whole) {
      if (!lastListed.at) lastListed.at = new Map(lastListed.docs.map(([p], i) => [p, i]));
      const { docs, at } = lastListed;
      for (const p of paths) {
        const entry = manifest.docs[p];
        const i = at.get(p);
        if ((!!entry && browseListed(p)) !== (i !== undefined)) whole = true;
        if (whole || !entry || i === undefined) continue;
        const before = docs[i - 1];
        const after = docs[i + 1];
        whole = (!!before && compareListed(manifest.docs[before[0]] ?? before[1], entry, titleOf(before[0]), titleOf(p)) > 0)
          || (!!after && compareListed(entry, manifest.docs[after[0]] ?? after[1], titleOf(p), titleOf(after[0])) > 0);
      }
    }
    if (whole) {
      render();
      return;
    }
    const changed = new Set(paths);
    /** @type {Set<string>} The folders above a changed document. */
    const dirs = new Set();
    for (const p of paths) for (let cut = p.lastIndexOf('/'); cut > 0; cut = p.lastIndexOf('/', cut - 1)) dirs.add(p.slice(0, cut));
    tallying = true;
    try {
      for (const band of bands) {
        const { update } = band;
        if (!update) continue;
        for (const el of /** @type {HTMLElement[]} */ ([...band.host.children])) {
          const dir = el.dataset.dirTarget;
          if (el.dataset.key === undefined || !(dir === undefined ? changed.has(el.dataset.relPath ?? '') : dirs.has(dir))) continue;
          const item = band.items.slice(band.first, band.last + 1).find((it) => band.keyOf(it) === el.dataset.key);
          if (item !== undefined) update(el, item);
        }
      }
    } finally {
      tallying = false;
      dirStatsAll = null;
    }
    if (paths.some((p) => selectedPaths.has(p))) detailsSection.sync();
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') store?.details?.refresh().catch(() => {});
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  /** @type {?(() => void)} */
  let releaseFolderLock = null;
  /**
   * Take the lock that marks a root folder open in this window, or report that another window holds it.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  const holdFolderLock = async (id) => {
    releaseFolderLock?.();
    releaseFolderLock = null;
    if (!navigator.locks) return true;
    return new Promise((resolve) => {
      navigator.locks.request(`scribe-folder:${id}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return undefined;
        }
        resolve(true);
        // The lock is held as long as this promise is pending, so the release is what settles it.
        return new Promise((release) => { releaseFolderLock = release; });
      }).catch(() => resolve(false));
    });
  };

  /**
   * Whether another window holds a root folder.
   * Call it before a pick closes the open folder, so a refusal leaves that folder open.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  const heldElsewhere = async (id) => {
    if (!isLibrary || !navigator.locks || id === store?.id) return false;
    return navigator.locks.request(`scribe-folder:${id}`, { ifAvailable: true }, (lock) => !lock).catch(() => true);
  };
  /** @param {LibraryStore} s */
  const refuseHeldElsewhere = (s) => {
    viewer._showToast(`“${s.root.name}” is already open in another window.`);
    shell?.focusFolderWindow?.(s.id);
  };
  /**
   * Tell the user a root folder could not be read.
   * @param {string} verb - What could not be done to it, as in "Couldn't open".
   * @param {string} name
   * @param {unknown} err
   */
  const reportRootFailure = (verb, name, err) => {
    const kind = err instanceof DOMException ? err.name : '';
    let reason = err instanceof Error ? err.message.replace(/\.$/, '') : 'the folder is not available';
    if (kind === 'NotAllowedError' || kind === 'SecurityError') reason = 'access to the folder was refused';
    viewer._showToast(kind === 'NotFoundError' ? `“${name}” is no longer there.` : `Couldn't ${verb} “${name}” — ${reason}.`);
  };
  /**
   * @param {LibraryStore} s
   * @param {{resumed?: boolean}} [opts] - `resumed` marks a launch reopening its last folder: the user asked for nothing, so a failure reports nothing.
   */
  const openLibrary = async (s, { resumed = false } = {}) => {
    if (isLibrary && !(await holdFolderLock(s.id))) {
      refuseHeldElsewhere(s);
      return;
    }
    store = s;
    sessions.connect(s);
    currentDir = '';
    dirHistory = [''];
    dirHistAt = 0;
    fieldFilters.clear();
    filterAllFolders = false;
    groupField = null;
    foldedGroups.clear();
    try {
      await store.init();
      // The details are read before the first draw, where a restored tab already shows them.
      // A file that cannot be read leaves them empty, and the root folder still opens.
      [manifest] = await Promise.all([store.readManifest(), store.details?.refresh().catch(() => {})]);
      if (store.details) {
        let queued = false;
        store.details.onChange = () => {
          detailsSection.dataChanged();
          // Batch edits call details.set() once per selected document in the same turn.
          if (queued) return;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            detailsChanged();
          });
        };
      }
      await engine.open(isLibrary ? store.id : null);
    } catch (err) {
      // A folder that cannot be read must not stay half-open, with the bar and menus acting as if it were open.
      store = null;
      manifest = null;
      sessions.reset();
      releaseFolderLock?.();
      releaseFolderLock = null;
      if (!resumed) reportRootFailure('open', s.root.name, err);
      render();
      syncHeadForStore();
      viewer._notifyMenuState();
      return;
    }
    // The root folder was closed, or another opened, while this one was being read.
    if (store !== s) return;
    // Adopt the manifest language immediately instead of calling _pickRecognizeLang, whose async load would let the queue below start runs in the previous language.
    if (manifest.recognizeLangs?.length) viewer._setRecognizeLang(manifest.recognizeLangs[0]);
    ingest = new LibraryIngest(store, manifest, {
      engine,
      onProgress: ({
        done, total, current, kind, pageDone, pageTotal, mode,
      }) => {
        if (kind === 'recognize') {
          const before = activeRun?.path ?? null;
          const now = performance.now();
          const runMode = mode ?? 'speed';
          if (!activeRun || activeRun.path !== current) {
            const entry = manifest?.docs[current];
            const pages = pageTotal ?? ((entry ? plannedPages(entry) : 0) || 1);
            activeRun = {
              path: current, mode: runMode, total: pages, done: 0, finishing: false, slots: [], tailStart: null, shown: 0, velocity: 0, frameAt: now,
            };
            for (let i = Math.min(fillWorkers(), pages); i > 0; i--) activeRun.slots.push({ start: now, pace: fillPace[runMode].first, first: true });
          }
          if (pageTotal && pageTotal !== activeRun.total) {
            activeRun.total = pageTotal;
            const want = Math.max(0, Math.min(fillWorkers(), pageTotal - activeRun.done));
            activeRun.slots.length = Math.min(activeRun.slots.length, want);
            while (activeRun.slots.length < want) activeRun.slots.push({ start: now, pace: fillPace[runMode][activeRun.done ? 'steady' : 'first'], first: !activeRun.done });
          }
          while (activeRun.done < (pageDone || 0)) {
            // Retire the oldest slot when a page finishes because progress events lack page IDs and replacing the largest predicted share raises the target least.
            // Running slots keep the pace recorded at their start so updating fillPace cannot lower their predicted progress.
            let oldest = -1;
            for (let i = 0; i < activeRun.slots.length; i++) if (oldest < 0 || activeRun.slots[i].start < activeRun.slots[oldest].start) oldest = i;
            if (oldest >= 0) {
              const [gone] = activeRun.slots.splice(oldest, 1);
              const pace = fillPace[runMode];
              const wave = gone.first ? 'first' : 'steady';
              pace[wave] += 0.35 * (Math.min(60000, Math.max(200, now - gone.start)) - pace[wave]);
            }
            activeRun.done++;
            if (activeRun.done + activeRun.slots.length < activeRun.total) activeRun.slots.push({ start: now, pace: fillPace[runMode].steady, first: false });
          }
          activeRun.finishing = runMode === 'quality' && !!pageTotal && activeRun.done >= pageTotal;
          if (activeRun.done >= activeRun.total || activeRun.finishing) {
            activeRun.slots.length = 0;
            if (activeRun.tailStart === null) activeRun.tailStart = now;
          }
          ranSinceEnd = true;
          fillWake();
          syncJobTick();
          if (manifest && visible && !searching() && !storageOpen) {
            tallying = true;
            try {
              for (const p of new Set([current, before])) {
                const entry = p ? manifest.docs[p] : null;
                if (!p || !entry) continue;
                for (const el of itemElems(p)) syncDocRing(el, p, entry);
                for (let cut = p.lastIndexOf('/'); cut > 0; cut = p.lastIndexOf('/', cut - 1)) {
                  const dir = p.slice(0, cut);
                  for (const el of body.querySelectorAll(`[data-dir-target="${CSS.escape(dir)}"]`)) syncDirRing(/** @type {HTMLElement} */ (el), dir, dirStatsOf(dir).text);
                }
              }
            } finally {
              tallying = false;
              dirStatsAll = null;
            }
          }
          const hash = manifest?.docs[current]?.hash;
          const tab = hash ? viewer._tabs.find((t) => t.libraryHash === hash && ownsTab(t)) : null;
          if (tab) {
            viewer._libraryRunProgress(tab.doc, {
              done: activeRun.done, total: activeRun.total, mode: runMode, cancel: () => { cancelRecognition([current]); },
            });
          }
          if (before !== current) syncRecognition();
          return;
        }
        if (current) {
          taskCounts = { done, total };
          ranSinceEnd = true;
        }
        indexCounts = { done, total };
        if (!current) {
          const ran = ranSinceEnd;
          ranSinceEnd = false;
          activeRun = null;
          if (storageBusy.has('index') && !rebuildPreparing && !ingest?.pendingCount()) {
            storageBusy.delete('index');
            if (storageOpen) openStorage();
          }
          const run = queueRun;
          if (!ingest?.recognizeLane.length) {
            queueRun = newQueueRun();
            if (run.failed.length) noticeFailures(run, true);
          }
          // Matching saved work needs every document's hash, which exists only once initial indexing finishes.
          if (store?.unrecorded && manifest && !confirmScrim && visible && surface.style.display !== 'none' && !ingest?.pendingCount()) {
            const entries = Object.values(manifest.docs);
            if (entries.length && entries.every((e) => e.status !== 'pending')) offerSavedWork().catch(() => { });
          }
          // The queue also drains here after idle ticks, which change nothing a card or row displays.
          if (ran) {
            const rebuild = () => {
              render();
              results.syncEmpty();
              rerunContent();
            };
            if (run.done) {
              const since = performance.now();
              const rebuildWhenClosed = () => {
                drainRebuildRaf = 0;
                if (body.querySelector('.scribe-library-ring.closing') && performance.now() - since < 1500) {
                  drainRebuildRaf = requestAnimationFrame(rebuildWhenClosed);
                  return;
                }
                rebuild();
              };
              drainRebuildRaf = requestAnimationFrame(rebuildWhenClosed);
            } else rebuild();
          } else {
            // Rasters stored meanwhile can fill result rows that were blank at pump time.
            results.repump();
          }
          syncRecognition();
          return;
        }
        syncJobTick();
      },
      onDocDone: (relPath) => {
        const doneEntry = manifest?.docs[relPath];
        // A tab adopted by a copy into the folder learns its hash once the ingest has computed it.
        if (doneEntry?.hash) for (const t of viewer._tabs) if (ownsTab(t) && t.libraryRelPath === relPath && !t.libraryHash) t.libraryHash = doneEntry.hash;
        if (doneEntry?.hash) sessions.dropPixels(doneEntry.hash);
        const recognized = ingest?.recognized?.relPath === relPath ? ingest.recognized : null;
        if (recognized && ingest) {
          ingest.recognized = null;
          const run = activeRun?.path === relPath ? activeRun : null;
          if (run) {
            fillHandoff = run.velocity;
            activeRun = null;
          }
          // Skip completion and failure updates for runs superseded by a revert, even if the abort arrived after the last page and reported 'done'.
          if (!silentStops.delete(relPath)) {
            if (recognized.outcome === 'done') {
              queueRun.done++;
              queueRun.donePages.set(relPath, (queueRun.donePages.get(relPath) ?? 0) + (run?.total ?? 0));
              queueRun.lastDone = relPath;
              if (visible && !searching() && !storageOpen && inReach(relPath) && !(doneEntry?.pagesToRecognize ?? 0)) doneHere.add(relPath);
            } else if (recognized.outcome === 'failed') {
              if (!queueRun.failed.includes(relPath)) queueRun.failed.push(relPath);
              noticeFailures(queueRun, false);
            } else if (recognized.outcome === 'no-language') {
              viewer._showBanner(`Recognition is paused because ${viewer._recognizeLangName(recognized.lang)} couldn’t be loaded.`, {
                actions: [{
                  label: 'Resume',
                  onClick: () => {
                    viewer._hideBanner();
                    setRecognitionPaused(false);
                  },
                }],
              });
            }
          }
          const tab = doneEntry?.hash ? viewer._tabs.find((t) => t.libraryHash === doneEntry.hash && ownsTab(t)) : null;
          if (tab) viewer._libraryRunEnded(tab.doc, recognized.outcome === 'done');
          // Redraw immediately instead of waiting for the 300 ms batch timer so the ring closes into its check mark from its current arc position.
          changedPaths.add(relPath);
          drawChanged();
          syncRecognition();
        }
        if (revertUndo && revertUndo.relPath === relPath) {
          if (revertUndo.phase === 'reverting') {
            revertUndo.phase = 'reverted';
            showRevertFeedback(relPath, 'reverted', 10000);
          } else if (revertUndo.phase === 'restoring') {
            revertUndo = null;
            showRevertFeedback(relPath, 'restored', 3000);
          }
        }
        // One redraw per burst rather than per document, and never while results are shown.
        changedPaths.add(relPath);
        if (!visible || searching()) return;
        if (ingestRenderTimer === null) {
          ingestRenderTimer = window.setTimeout(() => {
            ingestRenderTimer = null;
            drawChanged();
          }, 300);
        }
      },
      langs: () => viewer.scribe.opt.langs || ['eng'],
      activeHash: () => {
        const shown = viewer._activeViewer().doc;
        const tab = shown ? viewer._tabs.find((t) => t.doc === shown && ownsTab(t)) : null;
        return tab?.libraryHash ?? null;
      },
      shownDir: () => (visible && !searching() && !storageOpen ? currentDir : null),
      tabBusy: (hash) => viewer._tabs.some((t) => t.libraryHash === hash && ownsTab(t) && !!viewer._modes?.dirty(t)),
      autoRecognize: autoRecognizeOn,
      liveDoc: async (hash) => {
        const tab = viewer._tabs.find((t) => t.libraryHash === hash && ownsTab(t));
        if (tab) {
          await tab.doc.textReady;
          if (viewer._tabs.includes(tab) && !tab.doc._textMissing) {
            return {
              doc: tab.doc,
              checkpoint: async () => {
                tab.libraryDirty = true;
                tab.libraryRecognized = true;
                await saveTabIfDirty(tab);
              },
            };
          }
        }
        const pooled = sessions.takeLive(hash);
        return pooled ? { doc: pooled } : null;
      },
      releaseLiveDoc: (hash, doc) => sessions.adoptLive(hash, doc),
      redrawLive: (doc) => { viewer._redrawRecognized(doc).catch(() => { }); },
      sessions,
      onWalk: (walking) => {
        if (store !== s || walking === walkRunning) return;
        walkRunning = walking;
        window.clearTimeout(walkTimer);
        if (walking) {
          walkTimer = window.setTimeout(() => {
            walkShown = true;
            syncJob();
          }, 300);
        } else {
          walkShown = false;
          syncJob();
        }
        results.syncEmpty();
      },
    });
    const prior = resumeRecord;
    resumeRecord = null;
    const record = prior && prior.tabs.length && (!prior.folder || prior.folder === store.id) ? prior : null;
    restoringDocs = !!record && !record.lib;
    viewer._renderTabs();
    if (visible) applyForm();
    else if (columnReady()) activate({ render: false });
    else positionSurface();
    // Rendered before the first await, so the surface never paints empty.
    render();
    recentFolders = await LibraryStore.recentFolders();
    publishFolders();
    if (viewer._resumeOwner) {
      try { resumeStorage.setItem(OPEN_FOLDER_KEY, store.id); } catch { /* Storage unavailable. */ }
    }
    if (isLibrary && shell?.getFolderPath) {
      const opened = store;
      (async () => {
        // A stored handle whose path is missing from shell state is bound here via its directory listing.
        const r = await shell.getFolderPath(opened.id) ?? await LibraryStore.bindFolder(opened.root, opened.id);
        if (!r?.dir || destroyed) return;
        folderDirs.set(opened.id, r.dir);
        if (store === opened) syncBar();
        publishFolders();
      })().catch(() => { });
    }
    syncHeadForStore();
    syncFolderRows();
    viewer._notifyMenuState();
    // Restore before the folder scan, so restore latency does not scale with library size.
    if (record) {
      restoringTabs = true;
      try {
        // The recorded active tab opens first, so the document being read paints before its neighbors load.
        const toLibrary = !!record.lib;
        const activeRec = !toLibrary && record.active >= 0 ? record.tabs[record.active] : null;
        const ordered = activeRec ? [activeRec, ...record.tabs.filter((t) => t !== activeRec)] : record.tabs;
        let activeRestored = false;
        // The record keeps no groups, so every tab restores into the lane, where one preview replaces another.
        // Only the first recorded preview restores as one, so a second group's preview is not lost.
        let previewRestored = false;
        /** @type {Array<{rec: {hash: string, relPath: string, page: number, preview?: boolean}, tab: Object}>} */
        const placed = [];
        for (const rec of ordered) {
          if (destroyed || !manifest) break;
          // The hash finds a document even after a move or rename.
          // The path covers one recorded before ingest hashed it.
          let entryPath = null;
          let entry = null;
          if (rec.hash) {
            for (const [rp, e] of Object.entries(manifest.docs)) {
              if (e.hash === rec.hash) { entryPath = rp; entry = e; break; }
            }
          }
          if (!entry && rec.relPath && manifest.docs[rec.relPath]) { entryPath = rec.relPath; entry = manifest.docs[rec.relPath]; }
          if (!entry || !entryPath) continue;
          if (entry.hash && viewer._tabs.some((t) => t.libraryHash === entry.hash && ownsTab(t))) continue;
          // Never take the foreground from a document that reached it first (e.g. a shell-opened file).
          const background = toLibrary || viewer._activeTab >= 0;
          const tabsBefore = viewer._tabs.length;
          const preview = !!rec.preview && !previewRestored;
          if (preview) previewRestored = true;
          const saved = rec.view && Number.isFinite(rec.view.y) ? rec.view : null;
          const view = saved ? {
            n: rec.page || 0,
            pageY: saved.y,
            zoom: Number.isFinite(saved.zoom) && saved.zoom > 0.01 && saved.zoom < 100 ? saved.zoom : null,
            fit: saved.fit === 'fill-width' || saved.fit === 'whole-page' ? saved.fit : null,
            cx: Number.isFinite(saved.x) ? saved.x : 0,
          } : null;
          await openEntry(entryPath, entry, {
            pageN: rec.page || 0, background, preview, view,
          });
          // The active record opens first so its page paints first, and each open appends to the strip.
          // Each restored tab therefore moves to its recorded place among those already restored.
          const opened = viewer._tabs.length > tabsBefore
            ? viewer._tabs.find((t) => ownsTab(t) && (t.libraryRelPath === entryPath || (!!entry.hash && t.libraryHash === entry.hash))) : null;
          if (opened) {
            const recIdx = record.tabs.indexOf(rec);
            const before = placed.filter((p) => record.tabs.indexOf(p.rec) < recIdx).pop();
            const others = viewer._groupTabs(0).filter((t) => t !== opened);
            const to = before ? others.indexOf(before.tab) + 1 : (placed.length ? others.indexOf(placed[0].tab) : -1);
            if (to >= 0) viewer._moveTabWithin(0, viewer._groupTabs(0).indexOf(opened), to);
            placed.push({ rec, tab: opened });
            placed.sort((a, b) => record.tabs.indexOf(a.rec) - record.tabs.indexOf(b.rec));
            // Snap after each placement so tabs inserted ahead of the active one do not push it off screen while the rest load.
            viewer._tabStrip?.revealActive('instant');
          }
          if (!background && rec === activeRec && viewer._tabs.length > tabsBefore) activeRestored = true;
        }
        if (activeRestored) {
          // The background opens bumped the use counter past the active tab, so re-bump it to keep its worker pools warm.
          const activeTab = viewer._tabs[viewer._activeTab];
          if (activeTab) {
            activeTab.lastUse = ++viewer._tabUseCounter;
            viewer._applyTabResourcePolicy();
          }
        }
        if (toLibrary && !visible && !destroyed) activate({ render: false });
      } finally {
        restoringTabs = false;
        restoringDocs = false;
      }
      writeResumeRecord();
    }
    // Recompute full vs. column mode once restoringDocs clears, in case every recorded tab failed to reopen.
    if (record && visible && !destroyed) applyForm({ render: false });
    try {
      await ingest.scan();
    } catch (err) {
      // Like a root folder that fails to open, one that stops being readable during its first walk must not stay half-open.
      if (destroyed || store !== s) return;
      await closeFolder();
      if (!resumed) reportRootFailure('open', s.root.name, err);
      return;
    }
    if (destroyed || store !== s) return;
    if (ingest.queueWithinCap()) saveManifestSoon();
    render();
    ingest.start();
  };

  /** @param {string} name */
  const isImageName = (name) => IMAGE_EXTENSIONS.includes(((name || '').match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase());

  let creatingPdf = false;

  /**
   * Combine PDF and image files into a new PDF in the store and open it as a tab.
   * @param {File[]} files - Input files, filtered to PDFs, PNGs, and JPEGs and ordered by filename.
   */
  const createPdfFromFiles = async (files) => {
    if (!store || !ingest || creatingPdf) return;
    if (!(await store.ensureWritable())) {
      viewer._showToast(`Couldn't add a PDF — editing ${store.root.name} wasn't allowed.`);
      return;
    }
    // Match the filename comparator in scribeLib.openDocument, which pdfFromImages calls, so the name derived from picked[0] matches page 1.
    const picked = files.filter((f) => isImageName(f.name) || (f.name || '').toLowerCase().endsWith('.pdf'))
      .sort((a, b) => ((a.name > b.name) ? 1 : ((b.name > a.name) ? -1 : 0)));
    if (!picked.length) return;
    creatingPdf = true;
    try {
      let data;
      try {
        /** @type {ArrayBuffer[]} */
        const parts = [];
        for (let i = 0; i < picked.length;) {
          let end = i + 1;
          if (isImageName(picked[i].name)) {
            while (end < picked.length && isImageName(picked[end].name)) end += 1;
            parts.push(await pdfFromImages(picked.slice(i, end)));
          } else {
            parts.push(await picked[i].arrayBuffer());
          }
          i = end;
        }
        data = parts.length === 1 ? parts[0] : await mergePdfs(parts);
      } catch (err) {
        viewer._showToast(`Couldn't create a PDF from ${picked.length === 1 ? 'the file' : `${picked.length} files`} — ${err instanceof Error ? err.message : 'the files could not be read'}.`);
        return;
      }
      const baseName = picked[0].name.replace(/\.[^.]+$/, '');
      let relPath;
      try {
        relPath = await store.importSourceFile(`${baseName}.pdf`, new Blob([data], { type: 'application/pdf' }), currentDir);
      } catch (err) {
        viewer._showToast(`Couldn't add “${baseName}.pdf” — ${err instanceof Error ? err.message : 'the file could not be written'}.`);
        return;
      }
      const written = await store.readFile(relPath);
      await ingest.enqueue(relPath, { size: written.size, mtime: written.lastModified });
      selectedPaths.clear();
      selectedPaths.add(relPath);
      selAnchor = relPath;
      render({ revealSelection: true });
      ingest.start();
      await openEntry(relPath, manifest.docs[relPath]);
    } finally {
      creatingPdf = false;
    }
  };

  /**
   * Open a new PDF with no pages as a tab in Edit Pages mode.
   */
  const createDraft = async () => {
    // The phone UI edits pages in its Pages room, while draft saving requires desktop Edit Pages mode.
    // viewer._modes.pick('editPages') does not check _phoneUi and opens the hidden thumbnail sidebar, leaving the page area inset after the mode ends.
    if (readOnly || !store || !ingest || viewer._phoneUi) return;
    const dir = currentDir;
    await scribeLib.init({ font: true });
    const doc = await openDocumentFromFile(await writePdf({ pageMetricsArr: [new PageMetrics({ width: 612, height: 792 })], ocrArr: [] }), { pdfWorkerN: 1 });
    doc.deletePages([0]);
    doc.docHistory.clear();
    doc.history.clear();
    const tab = /** @type {ViewerTab} */ (await viewer._openDocAsTab(doc, 'Untitled.pdf'));
    // Set draftOwner only after Edit Pages mode starts, because draft tabs without an active Edit Pages session are closed.
    if (await viewer._modes.pick('editPages')) {
      tab.draftOwner = instanceId;
      tab.draftDir = dir;
    } else {
      viewer._closeTab(viewer._tabs.indexOf(tab), { force: true });
    }
  };

  const startIngestFiles = async (files) => {
    if (!store || !ingest) return;
    if (!(await store.ensureWritable())) {
      viewer._showToast(`Couldn't add the files — editing ${store.root.name} wasn't allowed.`);
      return;
    }
    const pdfs = files.filter((f) => (f.name || '').toLowerCase().endsWith('.pdf'));
    if (!pdfs.length) {
      viewer._showToast('This folder holds PDFs — none of the dropped files were PDFs.');
      return;
    }
    const names = files.map((f) => f.name || '');
    for (const file of pdfs) {
      try {
        const relPath = await store.importSourceFile(file.name, file, currentDir);
        // The OCR file is copied in under the PDF's final name, so a PDF renamed by a name collision still pairs with it.
        const ocrName = filesNamedForPdf(file.name, names).ocrFiles[0];
        const ocrFile = ocrName ? files.find((f) => f.name === ocrName) : null;
        /** @type {string|undefined} */
        let ocrWritten;
        if (ocrFile) {
          const finalStem = relPath.slice(relPath.lastIndexOf('/') + 1).replace(/\.pdf$/i, '');
          ocrWritten = (await store.importSourceFile(finalStem + ocrName.slice(file.name.replace(/\.pdf$/i, '').length), ocrFile, currentDir)).split('/').pop();
        }
        await ingest.enqueue(relPath, { size: file.size, mtime: file.lastModified }, { bulk: true, ocrName: ocrWritten });
        const sourcePath = String(shell?.pathForFile?.(file) || '').replace(/\\/g, '/');
        const sourceDir = sourcePath.slice(0, sourcePath.lastIndexOf('/'));
        justAdded.unshift({ relPath, from: sourceDir.slice(sourceDir.lastIndexOf('/') + 1) });
      } catch (err) {
        viewer._showToast(`Couldn't add “${file.name}” — ${err instanceof Error ? err.message : 'the file could not be written'}.`);
      }
    }
    render();
    ingest.start();
  };

  /**
   * Copy a freestanding tab's PDF into the folder root and bind the tab to the new entry.
   * @param {Object} tab
   * @param {?number} toIndex - Insertion index in the tab list once the tab is taken out of it, or null for after the folder's last open document.
   */
  const copyTabIntoFolder = async (tab, toIndex) => {
    // On a draft tab, tab.doc.images.pdfData is still the blank page from createDraft.
    // Drafts are written to the store when saved in Edit Pages mode.
    if (!store || !ingest || !manifest || !tab || ownsTab(tab) || tab.draftOwner != null) return;
    const folderName = store.root.name;
    if (!(await store.ensureWritable())) {
      viewer._showToast(`Couldn't copy “${tab.name}” into ${folderName} — editing the folder wasn't allowed.`);
      return;
    }
    const bytes = tab.doc?.images?.pdfData;
    if (!bytes) {
      viewer._showToast(`Couldn't copy “${tab.name}” into ${folderName} — its PDF data is not available.`);
      return;
    }
    const fromIndex = viewer._tabs.indexOf(tab);
    if (fromIndex < 0) return;
    const fileName = /\.pdf$/i.test(tab.name) ? tab.name : `${tab.name}.pdf`;
    const plain = typeof SharedArrayBuffer !== 'undefined' && bytes instanceof Uint8Array && bytes.buffer instanceof SharedArrayBuffer ? bytes.slice() : bytes;
    const file = new File([plain], fileName, { type: 'application/pdf', lastModified: Date.now() });
    let relPath;
    try {
      relPath = await store.importSourceFile(fileName, file, '');
      await ingest.enqueue(relPath, { size: file.size, mtime: file.lastModified });
    } catch (err) {
      viewer._showToast(`Couldn't copy “${tab.name}” into ${folderName} — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the file could not be written'}.`);
      return;
    }
    justAdded.unshift({ relPath, from: '' });
    // Clear filePath so reopening the original file from the desktop shell opens a new tab instead of focusing this document library copy.
    const { filePath } = tab;
    delete tab.filePath;
    tab.libraryOwner = instanceId;
    tab.libraryRelPath = relPath;
    // The ingest fills in the hash later.
    tab.libraryHash = manifest.docs[relPath]?.hash || undefined;
    wrapMutators(tab.doc, tab);
    let to = toIndex;
    if (to === null || to === undefined) {
      to = 0;
      viewer._tabs.forEach((t, i) => { if (t !== tab && ownsTab(t) && (t.libraryHash || t.libraryRelPath)) to = i - (i > fromIndex ? 1 : 0) + 1; });
    }
    viewer._moveTab(fromIndex, to);
    viewer._renderTabs();
    render();
    ingest.start();
    viewer._tabStrip?.showTabNote(viewer._stripIndex(tab), 'Copied into the folder', {
      actionLabel: 'Undo',
      onAction: () => { undoCopyIntoFolder(tab, relPath, fromIndex, filePath).catch(() => { }); },
    });
  };

  /**
   * Reverse a copy into the document library.
   * @param {Object} tab
   * @param {string} relPath
   * @param {number} fromIndex
   * @param {string} [filePath] - Original file path from the desktop shell to restore on the tab.
   */
  const undoCopyIntoFolder = async (tab, relPath, fromIndex, filePath) => {
    if (tab.libraryRelPath === relPath) {
      tab.libraryDirty = false;
      delete tab.libraryOwner;
      delete tab.libraryRelPath;
      delete tab.libraryHash;
      if (filePath && !viewer._tabs.some((t) => t.filePath === filePath)) tab.filePath = filePath;
      const at = viewer._tabs.indexOf(tab);
      if (at >= 0) viewer._moveTab(at, Math.min(fromIndex, viewer._tabs.length - 1));
      viewer._renderTabs();
    }
    justAdded = justAdded.filter((a) => a.relPath !== relPath);
    await forgetDocs([relPath]);
    if (store) {
      try {
        await store.deleteSourceFile(relPath);
      } catch (err) {
        viewer._showToast(`Couldn't remove “${titleOf(relPath)}” — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the file could not be deleted'}.`);
      }
    }
    render();
  };

  /**
   * Show the folder view with the tab's document selected and scrolled into view.
   * @param {Object} tab
   */
  const showTab = (tab) => {
    if (!store || !manifest) return;
    const relPath = tabRelPath(tab);
    if (!relPath || !manifest.docs[relPath]) {
      viewer._showToast(`Couldn't find “${tab?.name ?? 'the document'}” in ${store.root.name}.`);
      return;
    }
    showInLibrary([relPath]);
  };

  /**
   * Build the row of a tab's context menu that shows the tab's document in the system's file manager.
   * @param {{libraryRelPath?: string, libraryHash?: string}} tab
   * @returns {?{label: string, disabled: boolean, onPick: () => void}}
   */
  const fileManagerRow = (tab) => {
    const relPath = tabRelPath(tab);
    if (!store || !shell?.revealFile || !folderDirs.has(store.id) || !relPath) return null;
    return { label: revealLabel, disabled: manifest?.docs[relPath]?.status === 'missing', onPick: () => { showInFileManager(relPath); } };
  };

  // --- Event wiring -------------------------------------------------------

  /** @returns {Promise<?LibraryStore>} */
  const pickFolder = async () => {
    try {
      const s = await LibraryStore.connectNew();
      if ((await s.permissionState()) === 'granted') return s;
      viewer._showToast("Couldn't connect the folder — access to it was refused.");
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return null;
      viewer._showToast(`Couldn't connect the folder — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'something went wrong'}.`);
    }
    return null;
  };

  /**
   * Close the open root folder after saving and closing its open tabs.
   * @returns {Promise<boolean>} Whether the root folder closed (`false` if canceled at the unsaved-edits prompt).
   */
  const closeFolder = async () => {
    if (!store) return true;
    const unsaved = viewer._modes.dirtyTabs().filter((t) => ownsTab(t) || t.draftOwner === instanceId);
    if (unsaved.length) {
      const answer = await viewer._askSession(unsaved, 'close');
      if (answer === 'cancel') return false;
      for (const t of unsaved) if (!(await viewer._modes.settleTab(t, answer))) return false;
      if (!store) return false;
    }
    closeMovePicker();
    const folderTabs = viewer._tabs.filter((t) => (ownsTab(t) && (t.libraryHash || t.libraryRelPath)) || t.draftOwner === instanceId);
    for (const tab of folderTabs) await saveTabIfDirty(tab);
    while (fsOpBusy) await new Promise((resolve) => { setTimeout(resolve, 50); });
    ingest?.close();
    resetRunState();
    storageOpen = false;
    storageBusy.clear();
    storageSizes = null;
    storageWork = null;
    storageInventory = null;
    if (manifestTimer !== null) {
      window.clearTimeout(manifestTimer);
      manifestTimer = null;
      // Awaited, so that a deletion of the folder's data that follows the close cannot be undone by a manifest write still in flight.
      if (manifest && !discardOnClose) await store.writeManifest(manifest).catch(() => { });
    }

    // Awaited, so that a deletion of the folder's data that follows the close never meets the index's files still open.
    await engine.close().catch(() => { });

    // The registry lets go of the store, which drops the preview writes still queued.
    // The one under way is awaited, so that a deletion of the folder's data that follows the close never meets a preview file still open.
    sessions.connect(null);
    await sessions.writeQueue;
    results.dispose();
    selectedPaths.clear();
    clearUndo();
    selAnchor = null;
    clearSearch({ render: false });
    if (colSearchOpen) setColSearch(false, { still: true });
    filterDropdown.close();
    fieldFilters.clear();
    filterAllFolders = false;
    groupField = null;
    foldedGroups.clear();
    justAdded = [];
    currentDir = '';
    dirHistory = [''];
    dirHistAt = 0;
    store = null;
    manifest = null;
    ingest = null;
    releaseFolderLock?.();
    releaseFolderLock = null;
    // A folder's documents save their notes inside it, so they cannot stay open once it closes.
    // The active one closes last, so no document in between is attached only to be closed in turn.
    const activeTab = viewer._tabs[viewer._activeTab];
    for (let i = viewer._tabs.length - 1; i >= 0; i--) {
      if (folderTabs.includes(viewer._tabs[i]) && viewer._tabs[i] !== activeTab) viewer._closeTab(i, { force: true });
    }
    if (folderTabs.includes(activeTab)) viewer._closeTab(viewer._tabs.indexOf(activeTab), { force: true });
    viewer._renderTabs();
    if (visible) applyForm();
    else positionSurface();
    syncColumnToggle();
    syncHeadForStore();
    syncFolderRows();
    viewer._notifyMenuState();
    writeResumeRecord();
    if (viewer._resumeOwner) {
      try { resumeStorage.removeItem(OPEN_FOLDER_KEY); } catch { /* Storage unavailable. */ }
    }
    if (visible) render();
    return true;
  };
  const openFolder = async () => {
    const picked = await pickFolder();
    if (!picked) return;
    const s = await offerReconnect(picked);
    if (await heldElsewhere(s.id)) {
      refuseHeldElsewhere(s);
      return;
    }
    if (!(await closeFolder())) return;
    activate({ render: false });
    await openLibrary(s);
  };
  /**
   * Open a root folder from the Recent list.
   * The click is the user gesture a stored handle may need to regain its permission.
   * @param {FileSystemDirectoryHandle} handle
   */
  const openRecentFolder = async (handle) => {
    if (store && await sameEntry(store.root, handle)) {
      activate();
      return;
    }
    const s = await LibraryStore.forHandle(handle);
    try {
      if ((await s.permissionState()) !== 'granted' && (await s.requestPermission()) !== 'granted') {
        viewer._showToast(`Couldn't open “${handle.name}” — access to the folder was refused.`);
        return;
      }
    } catch (err) {
      viewer._showToast(`Couldn't open “${handle.name}” — ${err instanceof Error ? err.message.replace(/\.$/, '') : 'the folder is not available'}.`);
      return;
    }
    // Probe after permission is granted, because folderExists returns true when an unpermitted handle throws NotAllowedError.
    if (!(await LibraryStore.folderExists(handle))) {
      await offerMissingFolder(handle, s);
      return;
    }
    if (await heldElsewhere(s.id)) {
      refuseHeldElsewhere(s);
      return;
    }
    if (!(await closeFolder())) return;
    await LibraryStore.persistHandle(handle, { id: s.id });
    activate({ render: false });
    await openLibrary(s);
  };
  let rebuildPreparing = false;
  /**
   * Rebuild the search index from an empty one, and with it every document's cover.
   * Sidecars are untouched, so rebuilding the derived data cannot lose a user edit.
   * @param {{dropCaches?: boolean}} [opts] - `dropCaches` also deletes the covers and the page previews.
   * @returns {Promise<boolean>} Whether the rebuild started.
   */
  const rebuildIndex = async ({ dropCaches = false } = {}) => {
    if (!store || !manifest || !ingest || fsOpBusy || rebuildPreparing) return false;
    const s = store;
    const queue = ingest;
    rebuildPreparing = true;
    // The queue is held, not canceled, so a revert or a recognition the user asked for stays queued.
    queue.held = true;
    let scanning = false;
    try {
      for (const tab of viewer._tabs.filter((t) => ownsTab(t) && (t.libraryHash || t.libraryRelPath))) await saveTabIfDirty(tab);
      // The task in flight ends first, a recognition included, since it writes to the index and nothing queued here could run before it ends.
      await queue.settling;
      // A folder move or rename that began meanwhile ends first as well, since the scan must not walk a half-moved tree.
      while (fsOpBusy) await new Promise((resolve) => { setTimeout(resolve, 50); });
      if (store !== s || ingest !== queue) return false;
      fsOpBusy = true;
      scanning = true;
      if (dropCaches) {
        sessions.reset();
        await s.deleteCaches();
        if (store !== s) return false;
      }
      // The one search client answers for whichever folder is open, so no await stands between the check above and this call.
      await engine.reset().catch((err) => console.error('The search index could not be emptied.', err));
      if (store !== s || ingest !== queue) return false;
      queue.discoveryLane.length = 0;
      await queue.scan().catch(() => { });
      if (store !== s || ingest !== queue) return false;
      queue.enqueueRebuild();
      await s.writeManifest(queue.manifest);
    } finally {
      queue.held = false;
      if (scanning) fsOpBusy = false;
      rebuildPreparing = false;
    }
    if (store !== s || ingest !== queue) return false;
    render();
    rerunContent();
    queue.start();
    return true;
  };
  // --- Folder actions -----------------------------------------------------
  const previewClose = (/** @type {boolean} */ on) => viewer._tabStripElem?.classList.toggle('scribe-tab-close-preview', on);
  moreDropdown.attachTrigger(colMoreBtn);
  const closeFolderRow = isLibrary ? {
    svg: MENU_CLOSE_SVG, label: 'Close Folder', act: () => closeFolder(), hover: previewClose,
  } : null;
  const pauseRow = isLibrary ? {
    svg: MENU_PAUSE_SVG, label: 'Pause Indexing', act: toggleIndexingPause, disabledHint: () => (indexingState() === 'idle' ? 'Nothing is being indexed.' : null),
  } : null;
  const recognizeRow = isLibrary ? {
    svg: MENU_RECOGNIZE_SVG, label: 'Recognize Text', act: runRecognitionRow, disabledHint: () => (recognitionRow().state === 'none' ? 'Every document is searchable.' : null),
  } : null;
  const autoTip = `New documents totaling ${LibraryIngest.autoPageCap} pages or fewer are recognized as they arrive. Larger additions ask first.`;
  /**
   * Document-library actions listed in the actions menus.
   * A row's `disabledHint` returns why it cannot run now, or null.
   * A row with `checked` renders as a checkbox.
   * @type {Array<'sep' | {svg: string, label: string, act: () => void, disabledHint?: () => ?string, hover?: (on: boolean) => void, checked?: () => boolean, tip?: string}>}
   */
  const folderActions = [];
  if (isLibrary && shell?.revealFolder) {
    folderActions.push({
      svg: MENU_REVEAL_SVG,
      label: revealLabel,
      act: () => { if (store && folderDirs.has(store.id)) shell.revealFolder(store.id); },
      // Listing fallback leaves the path unknown when two checked directories share the root folder's name and listing.
      disabledHint: () => (store && !folderDirs.has(store.id) ? REVEAL_UNKNOWN_HINT : null),
    });
  }
  if (closeFolderRow && pauseRow && recognizeRow) {
    folderActions.push(
      { svg: MENU_FOLDER_SVG, label: 'Open Another Folder…', act: () => openFolder() },
      'sep',
      { svg: MENU_REFRESH_SVG, label: 'Refresh Folder', act: () => refreshBtn.click() },
      pauseRow,
      recognizeRow,
      ...(shell ? [{
        svg: '', label: 'Recognize New Documents Automatically', act: toggleAutoRecognize, checked: autoRecognizeOn, tip: autoTip,
      }] : []),
      { svg: MENU_STORAGE_SVG, label: 'Library Storage', act: () => openStorage() },
      'sep',
      closeFolderRow,
    );
  }
  if (!folderActions.length) {
    colMoreBtn.title = 'More';
    colMoreBtn.setAttribute('aria-label', 'More');
  }
  /** @type {?HTMLElement} */
  let openFolderItem = null;
  /** @type {?HTMLElement} */
  let closeFolderItem = null;
  /** @type {?HTMLElement} */
  let pauseItem = null;
  /** @type {?HTMLElement} */
  let storageItem = null;
  /** @type {?HTMLElement} */
  let recognizeItem = null;
  /** @type {?ReturnType<NonNullable<typeof viewer._appMenu>['addToggle']>} */
  let autoToggle = null;
  if (viewer._appMenu && isLibrary) {
    openFolderItem = viewer._appMenu.addAction('Open folder…', MENU_FOLDER_SVG, openFolder);
    // Sits directly under "Open file…".
    viewer._appMenu.menuElem.insertBefore(openFolderItem, viewer._appMenu.menuElem.children[1] ?? null);
    closeFolderItem = viewer._appMenu.addAction('Close folder', MENU_CLOSE_SVG, () => { if (store) closeFolder(); });
    viewer._appMenu.menuElem.insertBefore(closeFolderItem, openFolderItem.nextSibling);
    closeFolderItem.addEventListener('mouseenter', () => { if (store) previewClose(true); });
    closeFolderItem.addEventListener('mouseleave', () => previewClose(false));
    pauseItem = viewer._appMenu.addAction('Pause indexing', MENU_PAUSE_SVG, toggleIndexingPause);
    viewer._appMenu.menuElem.insertBefore(pauseItem, closeFolderItem.nextSibling);
    recognizeItem = viewer._appMenu.addAction('Recognize text', MENU_RECOGNIZE_SVG, runRecognitionRow);
    viewer._appMenu.menuElem.insertBefore(recognizeItem, pauseItem.nextSibling);
    if (shell) {
      autoToggle = viewer._appMenu.addToggle('Recognize new documents automatically', MENU_RECOGNIZE_SVG, autoRecognizeOn, toggleAutoRecognize);
      autoToggle.item.title = autoTip;
      viewer._appMenu.menuElem.insertBefore(autoToggle.item, recognizeItem.nextSibling);
    }
    storageItem = viewer._appMenu.addAction('Library storage', MENU_STORAGE_SVG, () => { if (store) openStorage(); });
    viewer._appMenu.menuElem.insertBefore(storageItem, (autoToggle?.item ?? recognizeItem).nextSibling);
  }
  const folderDocCount = () => viewer._tabs.filter((t) => ownsTab(t) && (t.libraryHash || t.libraryRelPath)).length;
  const closeFolderLabel = () => {
    const n = store ? folderDocCount() : 0;
    return n ? `Close Folder and ${n} Document${n === 1 ? '' : 's'}` : 'Close Folder';
  };
  const syncFolderRows = () => {
    const n = store ? folderDocCount() : 0;
    if (closeFolderRow) closeFolderRow.label = closeFolderLabel();
    const closeText = closeFolderItem && [...closeFolderItem.childNodes].find((c) => c.nodeType === Node.TEXT_NODE);
    if (closeText) closeText.textContent = n ? `Close folder and ${n} document${n === 1 ? '' : 's'}` : 'Close folder';
    const paused = indexingState() === 'paused';
    if (pauseRow) {
      pauseRow.label = paused ? 'Resume Indexing' : 'Pause Indexing';
      pauseRow.svg = paused ? MENU_RESUME_SVG : MENU_PAUSE_SVG;
    }
    if (pauseItem) {
      const pauseText = [...pauseItem.childNodes].find((c) => c.nodeType === Node.TEXT_NODE);
      if (pauseText) pauseText.textContent = paused ? 'Resume indexing' : 'Pause indexing';
      const glyph = pauseItem.querySelector('.scribe-app-menu-ic');
      if (glyph) glyph.innerHTML = paused ? MENU_RESUME_SVG : MENU_PAUSE_SVG;
    }
    const recognition = recognitionRow();
    const counts = recognition.state !== 'idle' ? ''
      : ` (${countFormat.format(recognition.paths.length)} document${recognition.paths.length === 1 ? '' : 's'}, ${countFormat.format(recognition.pages)} page${recognition.pages === 1 ? '' : 's'})`;
    const rowSvg = recognition.state === 'running' ? MENU_PAUSE_SVG : recognition.state === 'paused' ? MENU_RESUME_SVG : MENU_RECOGNIZE_SVG;
    if (recognizeRow) {
      recognizeRow.label = recognition.state === 'running' ? 'Pause Text Recognition' : recognition.state === 'paused' ? 'Resume Text Recognition' : `Recognize Text${counts}`;
      recognizeRow.svg = rowSvg;
    }
    if (recognizeItem) {
      const text = [...recognizeItem.childNodes].find((c) => c.nodeType === Node.TEXT_NODE);
      if (text) text.textContent = recognition.state === 'running' ? 'Pause text recognition' : recognition.state === 'paused' ? 'Resume text recognition' : `Recognize text${counts}`;
      const slot = recognizeItem.querySelector('.scribe-app-menu-ic');
      if (slot) slot.innerHTML = rowSvg;
      if (recognition.state === 'none' && store) recognizeItem.dataset.why = 'Every document is searchable.';
      else delete recognizeItem.dataset.why;
    }
    autoToggle?.sync();
    for (const item of [closeFolderItem, pauseItem, storageItem, recognizeItem, autoToggle?.item]) {
      if (!item) continue;
      const on = !!store && (item !== pauseItem || indexingState() !== 'idle') && (item !== recognizeItem || recognition.state !== 'none');
      item.classList.toggle('disabled', !on);
      item.ariaDisabled = on ? 'false' : 'true';
      item.tabIndex = on ? 0 : -1;
    }
  };
  syncFolderRows();
  // Tab opens and closes change the count, and every strip change pushes menu state.
  viewer.pdfViewerElem.addEventListener('scribe-menu-state-change', syncFolderRows);

  /**
   * Whether document contents should be searched automatically for `text`.
   * Single one- or two-character alphanumeric queries wait until explicitly forced.
   * @param {string} text
   */
  const wantContent = (text) => !/^[A-Za-z0-9]{1,2}$/.test(text) || contentSearch.forced === text;
  /**
   * Whether `text` ends with a one- or two-character word preceded by whitespace.
   * @param {string} text
   */
  const shortTrailing = (text) => /\s\S{1,2}$/.test(text);
  /** Return a key encoding the current search reach, location, and field filters. */
  const reachKeyNow = () => `${reachAll() ? 1 : 0}|${currentDir}|${JSON.stringify([...fieldFilters].map(([k, v]) => [k, [...v]]))}`;
  /** Bump the content-search version and re-render the document library view. */
  const contentChanged = () => {
    contentSearch.version++;
    render();
  };
  /** Display the current partial search response and store it as the held result. */
  const revealPartial = () => {
    const cs = contentSearch;
    if (cs.response && cs.query === filterText.trim()) cs.held = { query: cs.query, response: cs.response, tiers: cs.tiers };
    contentChanged();
  };
  /**
   * Send `text` to the content search engine.
   * Stale responses are dropped, and any newer queued query is sent next.
   * @param {string} text
   */
  const sendContent = (text) => {
    const allowed = narrowedPaths();
    const hashes = allowed ? /** @type {string[]} */ ([...new Set([...allowed].map((p) => manifest?.docs[p]?.hash).filter((h) => !!h))]) : null;
    const reachKey = reachKeyNow();
    const sent = { text, reachKey };
    contentSearch.sent = sent;
    contentSearch.wanted = null;
    clearTimeout(contentSearch.slowTimer);
    contentSearch.slowTimer = window.setTimeout(() => {
      if (contentSearch.sent === sent || (contentSearch.query === text && contentSearch.tiers === undefined)) {
        contentSearch.slow = true;
        subBar.classList.toggle('busy', searching());
      }
    }, SEARCH_SLOW_MS);
    /** Whether this request still matches the active search query and scope. */
    const live = () => searching() && filterText.trim() === text && reachKeyNow() === reachKey;
    /** Send any newer query queued while this request was in flight. */
    const sendNext = () => {
      if (contentSearch.wanted !== null && contentSearch.wanted !== text) sendContent(contentSearch.wanted);
      else contentSearch.wanted = null;
    };
    engine.query(text, hashes ? { hashes } : undefined, (tiers, cancelled) => {
      if (destroyed || !store || contentSearch.query !== text || contentSearch.reachKey !== reachKey) return;
      if (cancelled) {
        // An index change can cancel the ranked pass with no newer query queued, so re-run it here.
        if (!contentSearch.sent && contentSearch.wanted === null) rerunContent();
        return;
      }
      contentSearch.tiers = tiers;
      if (contentSearch.held && contentSearch.held.query === text) contentSearch.held.tiers = tiers;
      else if (!(contentSearch.response?.partial && shortTrailing(text))) {
        contentSearch.held = { query: text, response: /** @type {import('./search/searchClient.js').SearchResponse} */ (contentSearch.response), tiers };
      }
      contentChanged();
    }).then((response) => {
      if (destroyed || !store || contentSearch.sent !== sent) return;
      contentSearch.sent = null;
      if (!live()) {
        sendNext();
        return;
      }
      Object.assign(contentSearch, {
        query: text, reachKey, response, tiers: response.tiersPending ? undefined : null, error: null, allowed,
      });
      if (!(response.partial && shortTrailing(text)) && (response.docs.length || !response.tiersPending)) contentSearch.held = { query: text, response, tiers: contentSearch.tiers };
      contentChanged();
      sendNext();
    }).catch((err) => {
      console.error('Library search failed.', err);
      if (destroyed || !store || contentSearch.sent !== sent) return;
      contentSearch.sent = null;
      if (!live()) {
        sendNext();
        return;
      }
      Object.assign(contentSearch, {
        query: text, reachKey, response: null, tiers: null, error: err instanceof Error ? err.message : String(err), held: null, allowed,
      });
      contentChanged();
      sendNext();
    });
  };
  /**
   * Send `text` to the search engine, or store it as the single pending query while one is in flight.
   * @param {string} text
   */
  const requestContent = (text) => {
    if (contentSearch.sent) contentSearch.wanted = text;
    else sendContent(text);
  };
  /** Re-run content search for the current query text. */
  const rerunContent = () => {
    if (!searching()) return;
    const text = filterText.trim();
    if (wantContent(text)) requestContent(text);
  };
  /**
   * Return the content search state to display for the current query.
   * Returns null when the query does not run content search.
   * @returns {?import('./libraryResultsView.js').SearchContent}
   */
  const contentShown = () => {
    const text = filterText.trim();
    if (!wantContent(text)) return null;
    const cs = contentSearch;
    if (cs.query === text && cs.reachKey === reachKeyNow() && (cs.response || cs.error)) {
      const partialShort = !!cs.response?.partial && shortTrailing(text) && !cs.paused;
      const emptyPending = !!cs.response && !cs.response.docs.length && cs.tiers === undefined;
      if (!partialShort && !emptyPending) {
        return {
          query: text, response: cs.response, tiers: cs.tiers, error: cs.error, settled: !!cs.error || cs.tiers !== undefined,
        };
      }
    }
    if (cs.held) {
      return {
        query: cs.held.query, response: cs.held.response, tiers: cs.held.tiers, error: null, settled: false,
      };
    }
    return {
      query: text, response: null, tiers: null, error: null, settled: false,
    };
  };
  searchInput.addEventListener('input', () => {
    const was = searching();
    filterText = searchInput.value;
    searchField.classList.toggle('has-text', !!filterText);
    syncClearTitle();
    if (!searching()) {
      if (was) endSearch();
      render();
      return;
    }
    const text = filterText.trim();
    contentSearch.forced = null;
    contentSearch.paused = false;
    clearTimeout(contentSearch.pauseTimer);
    contentSearch.pauseTimer = window.setTimeout(() => {
      contentSearch.paused = true;
      if (contentSearch.query === text && contentSearch.response?.partial) revealPartial();
    }, SEARCH_PAUSE_MS);
    if (wantContent(text)) requestContent(text);
    else contentSearch.wanted = null;
    render();
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (searchInput.value) {
        clearSearch();
        return;
      }
      if (finderBar?.iconAtRest() && barSwapped) {
        searchInput.blur();
        findBtn.focus();
        return;
      }
      if (colSearchOpen) {
        closeColSearch();
        return;
      }
      const first = /** @type {?HTMLElement} */ (body.querySelector('[data-rel-path]'));
      if (first) first.focus();
      else searchInput.blur();
      return;
    }
    if (e.key === 'ArrowDown' && !e.isComposing && searching() && results.focusList()) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && searching()) {
      const text = filterText.trim();
      if (!wantContent(text)) {
        contentSearch.forced = text;
        requestContent(text);
        render();
      } else if (!contentSearch.paused && contentSearch.response?.partial && shortTrailing(text)) {
        clearTimeout(contentSearch.pauseTimer);
        contentSearch.paused = true;
        revealPartial();
      }
    }
  });
  // A blurred input scrolls back to the head of its value, so the browser's own caret placement would land there.
  searchInput.addEventListener('mousedown', (e) => {
    if (document.activeElement === searchInput) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length);
  });
  clearBtn.addEventListener('click', () => {
    if (colSearchOpen && !searchInput.value) {
      closeColSearch();
      return;
    }
    if (finderBar && barSwapped) finderBar.focus();
    clearSearch();
    searchInput.focus();
  });

  const SORT_LABELS = {
    name: 'Name', added: 'Date added', opened: 'Last opened', pages: 'Pages', size: 'Size', custom: 'Custom',
  };
  const syncSortUI = () => {
    sortLabelElem.textContent = SORT_LABELS[sortMode];
    for (const item of sortItems) item.classList.toggle('on', item.dataset.mode === sortMode);
    fitColBar();
  };
  const sortDropdown = createDropdown({
    show: (anchor) => {
      syncSortUI();
      fillGroupMenu();
      if (form === 'column') {
        hostMenuUnder(sortMenu, anchor);
      } else if (sortMenu.parentElement !== sortWrap) {
        sortWrap.appendChild(sortMenu);
        Object.assign(sortMenu.style, { left: '', top: '', right: '' });
      }
      sortMenu.style.display = '';
      return sortMenu;
    },
    hide: () => {
      sortMenu.style.display = 'none';
    },
    rows: '.scribe-library-menu-item',
  });
  sortDropdown.attachTrigger(sortBtn);
  /** @param {Event} e */
  const onSortItemClick = (e) => {
    sortMode = /** @type {string} */ (/** @type {HTMLElement} */ (e.currentTarget).dataset.mode);
    sortDir = SORT_DEFAULT_DIR[sortMode];
    syncSortUI();
    sortDropdown.close();
    render();
  };
  for (const item of sortItems) item.addEventListener('click', onSortItemClick);
  syncSortUI();
  const syncOthersItem = () => {
    othersItem.classList.toggle('on', showOthers);
    othersItem.setAttribute('aria-checked', String(showOthers));
  };
  syncOthersItem();
  othersItem.addEventListener('click', () => {
    showOthers = !showOthers;
    if (persistPrefs) {
      try {
        window.localStorage.setItem(OTHERS_STORAGE_KEY, showOthers ? '1' : '0');
      } catch { /* localStorage unavailable. */ }
    }
    syncOthersItem();
    sortDropdown.close();
    render();
  });

  const syncViewUI = () => {
    gridViewBtn.classList.toggle('on', viewMode === 'grid');
    listViewBtn.classList.toggle('on', viewMode === 'list');
    compactViewBtn.classList.toggle('on', viewMode === 'compact');
    gridViewBtn.setAttribute('aria-pressed', String(viewMode === 'grid'));
    listViewBtn.setAttribute('aria-pressed', String(viewMode === 'list'));
    compactViewBtn.setAttribute('aria-pressed', String(viewMode === 'compact'));
    const glyph = colViewBtn.querySelector('.scribe-library-colview-glyph');
    if (glyph) glyph.innerHTML = viewMode === 'grid' ? VIEW_GRID_SVG : viewMode === 'list' ? VIEW_LIST_SVG : VIEW_COMPACT_SVG;
    colViewBtn.title = `View: ${viewMode === 'grid' ? 'Grid' : viewMode === 'list' ? 'List' : 'Compact'}`;
    fitColBar();
  };
  syncViewUI();
  /** @param {'grid' | 'list' | 'compact'} mode */
  const setViewMode = (mode) => {
    if (viewMode === mode) return;
    viewMode = mode;
    if (persistPrefs) {
      try {
        window.localStorage.setItem(VIEW_STORAGE_KEY, mode);
      } catch { /* localStorage unavailable. */ }
    }
    syncViewUI();
    // The results view is mode-independent, so a toggle there must not rebuild anything.
    // The new mode applies when the reader goes back to the grid.
    if (!searching()) render();
  };
  gridViewBtn.addEventListener('click', () => setViewMode('grid'));
  listViewBtn.addEventListener('click', () => setViewMode('list'));
  compactViewBtn.addEventListener('click', () => setViewMode('compact'));
  const viewMenu = document.createElement('div');
  viewMenu.className = 'scribe-library-menu scribe-library-view-menu';
  viewMenu.setAttribute('role', 'menu');
  viewMenu.style.display = 'none';
  /** @type {HTMLElement[]} */
  const viewItems = [];
  for (const [mode, label] of [['grid', 'Grid'], ['list', 'List'], ['compact', 'Compact']]) {
    const item = document.createElement('div');
    item.className = 'scribe-library-menu-item';
    item.setAttribute('role', 'menuitemradio');
    item.dataset.mode = mode;
    item.innerHTML = `${MENU_CHECK_SVG}${label}`;
    item.addEventListener('click', () => {
      viewDropdown.close();
      setViewMode(/** @type {'grid' | 'list' | 'compact'} */(mode));
    });
    viewMenu.appendChild(item);
    viewItems.push(item);
  }
  const viewDropdown = createDropdown({
    show: (anchor) => {
      for (const item of viewItems) {
        item.classList.toggle('on', item.dataset.mode === viewMode);
        item.setAttribute('aria-checked', String(item.dataset.mode === viewMode));
      }
      hostMenuUnder(viewMenu, anchor);
      viewMenu.style.display = '';
      return viewMenu;
    },
    hide: () => {
      viewMenu.style.display = 'none';
    },
    rows: '.scribe-library-menu-item',
  });
  viewDropdown.attachTrigger(colViewBtn);

  const newDropdown = createDropdown({
    show: (anchor) => {
      if (form === 'column') {
        hostMenuUnder(newMenu, anchor);
      } else if (newMenu.parentElement !== newWrap) {
        newWrap.appendChild(newMenu);
        Object.assign(newMenu.style, { left: '', top: '', right: '' });
      }
      newPdfItem.style.display = viewer._phoneUi ? 'none' : '';
      newMenu.style.display = '';
      return newMenu;
    },
    hide: () => {
      newMenu.style.display = 'none';
    },
    rows: '.scribe-library-menu-item',
  });
  newDropdown.attachTrigger(newBtn);
  newFolderItem.addEventListener('click', () => {
    newDropdown.close();
    createNewFolder();
  });
  newPdfItem.addEventListener('click', () => {
    newDropdown.close();
    createDraft();
  });
  // Write permission is asked for before the picker opens, since the picker's dialog ends the gesture a prompt needs.
  newPdfFromFilesItem.addEventListener('click', async () => {
    newDropdown.close();
    if (store && await store.ensureWritable()) newPdfInput.click();
  });
  addPdfsItem.addEventListener('click', async () => {
    newDropdown.close();
    if (store && await store.ensureWritable()) fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) startIngestFiles([...fileInput.files]);
    fileInput.value = '';
  });
  newPdfInput.addEventListener('change', () => {
    if (newPdfInput.files?.length) createPdfFromFiles([...newPdfInput.files]);
    newPdfInput.value = '';
  });

  refreshBtn.addEventListener('click', async () => {
    // A scan over a half-renamed tree would mint duplicate entries, so refresh waits out any folder operation.
    if (!store || !ingest || fsOpBusy) return;
    const s = store;
    try {
      await ingest.scan();
    } catch (err) {
      if (store === s) reportRootFailure('refresh', s.root.name, err);
    }
    if (store !== s || !ingest) return;
    render();
    ingest.start();
  });

  jobBtn.addEventListener('click', () => {
    if (!ingest) return;
    const { act } = jobBtn.dataset;
    if (act === 'pause') {
      pauseIndexing();
    } else if (act === 'resume') {
      resumeIndexing();
    } else if (act === 'recognize-pause' || act === 'recognize-resume') {
      setRecognitionPaused(act === 'recognize-pause');
    } else if (act === 'recognize-cancel') {
      const running = ingest.inFlight.find((t) => t.kind === 'recognize');
      if (running) cancelRecognition([running.relPath]);
    }
  });

  // With no folder connected, a dropped folder is refused here, since the viewer would open its files as tabs.
  surface.addEventListener('drop', (e) => {
    if (readOnly || store) return;
    const items = [...(e.dataTransfer?.items ?? [])];
    if (!items.some((item) => item.kind === 'file' && item.webkitGetAsEntry()?.isDirectory)) return;
    e.preventDefault();
    e.stopPropagation();
    viewer._showToast('Drop a PDF to open it, or use Open Folder… to browse a whole folder.');
  });

  /**
   * Open the dropped PDFs that already live in the folder as the folder's documents.
   * Only a desktop shell knows where a dropped file lives, so a browser gets every file back.
   * @param {File[]} files
   * @param {{group?: 0|1, move?: boolean}} [target] - Where the documents open, as `openEntry` takes it.
   * @returns {Promise<File[]>} The files left to place: those that live elsewhere, less the OCR and session files dropped beside an opened PDF.
   */
  const openDroppedFromFolder = async (files, target = {}) => {
    if (!store || !manifest || !ingest) return files;
    const folderPath = String((await shell?.getFolderPath?.(store.id).catch(() => null))?.path || '').replace(/\\/g, '/');
    if (!folderPath) return files;
    const names = files.map((f) => f.name || '');
    const opened = new Set();
    const besideOpened = new Set();
    for (const f of files) {
      if (!(f.name || '').toLowerCase().endsWith('.pdf')) continue;
      const p = String(shell.pathForFile(f) || '').replace(/\\/g, '/');
      if (!p.startsWith(`${folderPath}/`)) continue;
      opened.add(f);
      const named = filesNamedForPdf(f.name, names);
      for (const name of [...named.ocrFiles, ...named.scribeFiles]) besideOpened.add(name);
      const relPath = p.slice(folderPath.length + 1);
      if (!manifest.docs[relPath]) await ingest.enqueue(relPath, { size: f.size, mtime: f.lastModified });
      await openEntry(relPath, manifest.docs[relPath], target);
    }
    if (opened.size) ingest.start();
    return files.filter((f) => !opened.has(f) && !besideOpened.has(f.name || ''));
  };

  /**
   * Take the files of a drop into the folder being browsed.
   * @param {DragEvent} e
   */
  const takeFileDrop = async (e) => {
    const files = await filesFromDropEvent(e);
    // A drag can name 'Files' and still resolve to nothing, e.g. an empty folder.
    if (!files.length) return;
    const images = files.filter((f) => isImageName(f.name));
    if (!images.length && !files.some((f) => (f.name || '').toLowerCase().endsWith('.pdf'))) {
      viewer._showToast('This folder holds PDFs — none of the dropped files were PDFs or images.');
      return;
    }
    const outside = await openDroppedFromFolder(files);
    // The whole drop goes along, so an OCR file dropped beside its PDF is copied in with it.
    if (outside.some((f) => (f.name || '').toLowerCase().endsWith('.pdf'))) await startIngestFiles(outside);
    if (images.length) await createPdfFromFiles(images);
  };

  // Word-text and comment edits commit through editable elements rather than ScribeDoc methods, so any input event marks the active library tab dirty.
  const onInput = () => {
    const tab = viewer._tabs[viewer._activeTab];
    if (!tab?.libraryHash) return;
    tab.libraryDirty = true;
    if (tab.preview) {
      tab.preview = false;
      viewer._renderTabs();
    }
  };

  viewer.pdfViewerElem.addEventListener('input', onInput, true);
  const offRecents = viewer._recents.onChange(() => {
    if (!visible || store) return;
    if (!recentExit) {
      render();
      return;
    }
    // A row still on its way out finishes first, so the redraw cannot cut its motion short.
    if (renderAfterExit) return;
    renderAfterExit = true;
    recentExit.then(() => {
      renderAfterExit = false;
      if (visible && !store) render();
    });
  });

  // Two single-slot hooks on the viewer: the first instance sets them, and they mark any instance's tab dirty.
  const ownsEditHooks = !viewer.scribe.onAnnotationsEdited;
  if (ownsEditHooks) {
    // Pointer-made annotations commit without an input event or a ScribeDoc method, so the edit signal is what marks the tab dirty and the document edited.
    viewer.scribe.onAnnotationsEdited = () => {
      const d = /** @type {any} */ (viewer.doc);
      if (!d) return;
      d._libraryEdited = true;
      const target = d._libraryDirtyTarget;
      if (!target) return;
      target.libraryDirty = true;
      if (target.preview) {
        target.preview = false;
        viewer._renderTabs();
      }
    };
    // A turn can settle after a tab switch, so this hook resolves the owner from the document rather than the active tab.
    viewer.onAssistantHistoryEdited = (doc) => {
      const target = /** @type {any} */ (doc)?._libraryDirtyTarget;
      if (target) target.libraryDirty = true;
    };
  }
  const autosaveTimer = window.setInterval(() => {
    saveTabIfDirty(viewer._tabs[viewer._activeTab]);
    writeResumeRecord();
  }, AUTOSAVE_INTERVAL_MS);

  const onPageHide = () => {
    writeResumeRecord();
    for (const tab of viewer._tabs) saveTabIfDirty(tab);
  };
  window.addEventListener('pagehide', onPageHide);

  // Pointer and focus both feed the flag, since clicks on the page land on non-focusable elements and leave focus where it was.
  let docEngaged = false;
  const trackEngagement = (e) => {
    const sc = viewer.scribe.scrollContainer;
    docEngaged = !!(sc && e.target instanceof Node && (sc.contains(e.target) || viewer._searchBar?.findGroupElem.contains(e.target)));
  };
  viewer.pdfViewerElem.addEventListener('pointerdown', trackEngagement, true);
  viewer.pdfViewerElem.addEventListener('focusin', trackEngagement, true);

  const focusSearch = () => {
    if (controlsIn === 'col') {
      openColSearch();
      return;
    }
    if (finderBar && barSwapped) finderBar.focus();
    else searchInput.focus();
    searchInput.select();
  };
  const hasWindow = () => visible && (form === 'full' || surface.contains(document.activeElement));
  const onFindShortcut = (e) => {
    if (!hasWindow()) return;
    if (!((e.key === 'f' || e.key === 'F') && (e.ctrlKey || e.metaKey) && !e.altKey)) return;
    e.preventDefault();
    e.stopPropagation();
    focusSearch();
  };
  document.addEventListener('keydown', onFindShortcut, true);
  const goBack = () => {
    if (searching()) {
      clearSearch();
      return;
    }
    if (dirHistAt === 0) return;
    dirHistAt -= 1;
    openDir(dirHistory[dirHistAt], { push: false });
  };
  const goForward = () => {
    if (searching() || dirHistAt >= dirHistory.length - 1) return;
    dirHistAt += 1;
    openDir(dirHistory[dirHistAt], { push: false });
  };
  backBtn.addEventListener('click', goBack);
  fwdBtn.addEventListener('click', goForward);
  /** @type {{x: number, y: number} | null} */
  let titleMenuPoint = null;
  const titleDropdown = createDropdown({
    show: () => {
      if (!store) return null;
      titleMenu.replaceChildren();
      const segs = currentDir ? currentDir.split('/') : [];
      const rootLabel = isLibrary ? store.root.name : opts.name;
      const path = currentDir;
      const name = segs.at(-1) ?? rootLabel;
      const heading = document.createElement('div');
      heading.className = 'folder-name';
      heading.textContent = name;
      const divider = document.createElement('div');
      divider.className = 'scribe-library-menu-sep';
      titleMenu.append(heading, divider);
      titleMenu.setAttribute('aria-label', name);
      /** @param {string} label @param {string} icon @param {() => void} action */
      const add = (label, icon, action) => {
        const item = document.createElement('div');
        item.className = 'scribe-library-menu-item';
        item.setAttribute('role', 'menuitem');
        const glyph = document.createElement('span');
        glyph.className = 'menu-icon';
        glyph.setAttribute('aria-hidden', 'true');
        glyph.innerHTML = icon;
        item.append(glyph, document.createTextNode(label));
        item.addEventListener('click', () => {
          titleDropdown.close(true);
          action();
        });
        titleMenu.appendChild(item);
      };
      add('Copy name', CM_COPY_SVG, async () => {
        try { await navigator.clipboard.writeText(name); } catch { viewer._showToast('Couldn’t copy the name.'); }
      });
      const folderId = store.id;
      if (isLibrary && folderDirs.has(folderId) && (path ? shell?.revealFile : shell?.revealFolder)) {
        add(revealLabel, MENU_REVEAL_SVG, () => {
          if (path) shell.revealFile(folderId, path);
          else shell.revealFolder(folderId);
        });
      }
      const host = viewer.pdfViewerElem;
      host.appendChild(titleMenu);
      titleMenu.style.display = '';
      const bounds = host.getBoundingClientRect();
      const anchor = titleName.getBoundingClientRect();
      const point = titleMenuPoint ?? { x: anchor.left, y: anchor.bottom };
      titleMenu.style.left = `${Math.max(4, Math.min(point.x - bounds.left, bounds.width - titleMenu.offsetWidth - 4))}px`;
      titleMenu.style.top = `${Math.max(4, Math.min(point.y - bounds.top, bounds.height - titleMenu.offsetHeight - 4))}px`;
      titleName.setAttribute('aria-expanded', 'true');
      return titleMenu;
    },
    hide: () => {
      titleMenu.style.display = 'none';
      titleName.setAttribute('aria-expanded', 'false');
      titleWrap.appendChild(titleMenu);
    },
    rows: '.scribe-library-menu-item',
  });
  titleName.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    titleMenuPoint = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null;
    titleDropdown.open(titleName, 'first');
  });
  titleName.addEventListener('click', (e) => {
    if (e.ctrlKey && !titleDropdown.isOpen()) {
      titleMenuPoint = { x: e.clientX, y: e.clientY };
      titleDropdown.open(titleName, 'first');
    }
  });
  if (finderBar) {
    titleMenu.classList.add('scribe-library-title-context', 'scribe-library-new-menu');
    titleName.tabIndex = 0;
    titleName.setAttribute('role', 'button');
    titleName.setAttribute('aria-expanded', 'false');
    titleName.addEventListener('keydown', (e) => {
      if (!(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10') || e.key === 'Enter' || e.key === ' ')) return;
      e.preventDefault();
      titleMenuPoint = null;
      titleDropdown.open(titleName, 'first');
    });
  }
  /** @param {KeyboardEvent} e */
  const onNavShortcut = (e) => {
    if (!hasWindow() || docEngaged || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]')) return;
    if (e.key === '[') goBack();
    else if (e.key === ']') goForward();
    else if (e.key === 'ArrowUp' && currentDir) openDir(currentDir.includes('/') ? currentDir.slice(0, currentDir.lastIndexOf('/')) : '');
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener('keydown', onNavShortcut, true);
  // The document's keyboard scope is off while the surface is in front, which silences its Ctrl+O, so the surface answers it.
  /** @param {KeyboardEvent} e */
  const onOpenShortcut = (e) => {
    if (!visible || form !== 'full') return;
    if (!((e.key === 'o' || e.key === 'O') && (e.ctrlKey || e.metaKey) && !e.altKey)) return;
    e.preventDefault();
    e.stopPropagation();
    viewer.runMenuCommand('open');
  };
  document.addEventListener('keydown', onOpenShortcut, true);

  // Document-level like the find shortcut, so it works with focus anywhere on the surface, never inside a text field.
  /** @param {KeyboardEvent} e */
  const onSelectAll = (e) => {
    if (!hasWindow() || docEngaged) return;
    if (!((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey)) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]')) return;
    const paths = new Set(bands.flatMap((band) => band.items.map(band.pathOf)).filter(Boolean));
    if (!paths.size) return;
    e.preventDefault();
    e.stopPropagation();
    selectedPaths.clear();
    for (const p of paths) selectedPaths.add(p);
    selAnchor = null;
    syncSelectionUI();
  };
  document.addEventListener('keydown', onSelectAll, true);

  Object.assign(api, {
    // Only a spec reads the search client from the instance.
    engine,
    placeBands: () => placeBands(),
    kind: opts.kind,
    libraryHash: opts.libraryHash ?? null,
    libraryOwner: opts.libraryOwner ?? null,
    visible: () => visible,
    covering: () => visible && form === 'full',
    columnWidth: () => (visible && form === 'column' && columnOpen ? columnShown() : 0),
    containsNode: (/** @type {Node} */ node) => surface.contains(node),
    fileDropTarget: (/** @type {DragEvent} */ e) => {
      if (readOnly || !store) return null;
      // A folder that fills the window has the toolbar too, so the whole app is its target.
      if (!(visible && form === 'full') && !(e.target instanceof Node && surface.contains(e.target))) return null;
      // Mid-drag the payload exposes MIME types but never file names, so the count has to go by type.
      let imageN = 0;
      let otherN = 0;
      for (const item of e.dataTransfer?.items ?? []) {
        if (item.kind !== 'file') continue;
        if (IMAGE_MIME_TYPES.includes(item.type)) imageN += 1;
        else otherN += 1;
      }
      const rect = surface.getBoundingClientRect();
      if (imageN && !otherN) return { rect, text: `Create a PDF from ${imageN === 1 ? '1 image' : `${imageN} images`}` };
      // The files land in the folder being browsed.
      return { rect, text: `Copy into ${currentDir ? currentDir.slice(currentDir.lastIndexOf('/') + 1) : store.root.name}` };
    },
    takeFileDrop,
    focusSearch,
    ...(isLibrary ? {
      connected: () => !!store,
      searchStats: () => engine.stats(),
      openFolder,
      rebuildIndex,
      indexingState,
      toggleIndexingPause,
      recognitionMenu: () => {
        const row = recognitionRow();
        return { state: row.state, docs: row.state === 'idle' ? row.paths.length : 0, pages: row.state === 'idle' ? row.pages : 0 };
      },
      runRecognitionRow,
      autoRecognize: () => (shell && store ? autoRecognizeOn() : null),
      toggleAutoRecognize,
      recognitionOf: (tab) => {
        const relPath = pathOfTab(tab);
        const entry = relPath ? manifest?.docs[relPath] : null;
        if (!entry || !ingest) return null;
        const indexed = entry.status === 'indexed' && entry.pagesToRecognize !== undefined;
        const queued = !!entry.ocrQueued;
        const running = ingest.inFlight.some((t) => t.kind === 'recognize' && t.relPath === relPath);
        const otherRunning = ingest.inFlight.some((t) => t.kind === 'recognize' && t.relPath !== relPath);
        const urgent = ingest.recognizeLane.some((r) => r.relPath === relPath && r.urgent);
        // Leave waiting false for non-urgent documents while the queue is paused so the viewer still offers Start to run them immediately.
        const waiting = queued && !running && (urgent || !manifest.recognizePaused);
        return {
          pages: indexed ? /** @type {number} */ (entry.pagesToRecognize) : null,
          pageCount: entry.pageCount,
          layerTrusted: entry.layerTrusted !== false,
          queued,
          waiting,
          waitingOn: !waiting ? null : !indexed ? 'index' : otherRunning ? 'other' : 'queue',
          recognized: entry.recognizedAt !== undefined,
          textFile: !!entry.ocrFile,
        };
      },
      requestRecognize: (tab, run) => {
        const relPath = pathOfTab(tab);
        if (relPath) queueRecognize([relPath], { urgent: true, run });
      },
      cancelRecognize: (tab) => {
        const relPath = pathOfTab(tab);
        if (relPath) cancelRecognition([relPath]);
      },
      keepRecognizing: (tab, saved) => ownsTab(tab) && !!ingest?.keepRecognizing(tab.doc, saved),
      sessionEnded: () => { ingest?.start(); },
      setRecognizeLangs: (langs) => {
        if (!manifest || manifest.recognizeLangs?.join() === langs.join()) return;
        manifest.recognizeLangs = langs;
        saveManifestSoon();
      },
      openStorage,
      closeFolder,
      ownsTab: (/** @type {?{libraryHash?: string, libraryRelPath?: string}} */ tab) => ownsTab(tab) && !!(tab?.libraryHash || tab?.libraryRelPath),
      closeFolderLabel,
      folderName: () => store?.root.name ?? '',
      folderId: () => store?.id || null,
      copyTabIntoFolder,
      openDroppedFromFolder,
      showTab,
      fileManagerRow,
      openByHash,
    } : {}),
    positionSurface,
    ...(opts.onClose ? { close: opts.onClose } : {}),
    show: () => {
      if (!visible) activate();
      else if (form === 'column' && !columnOpen) {
        columnOpen = true;
        applyForm();
      }
    },
    hide: () => {
      if (visible) deactivate();
    },
    phoneUiChanged: () => {
      if (visible) applyForm();
      else if (columnHidByPhone && !viewer._phoneUi && columnReady()) activate();
      else syncColumnToggle();
    },
    docOpened: () => {
      syncShowingUI();
      // A queued document is recognized next once its tab is the one in front.
      ingest?.start();
      if (!visible) {
        syncColumnToggle();
        return;
      }
      if (isLibrary) applyForm();
      else deactivate();
      writeResumeRecord();
    },
    showingChanged: syncShowingUI,
    emptied: () => {
      syncShowingUI();
      if (!visible) activate();
      else applyForm();
      writeResumeRecord();
    },
    saveTabIfDirty,
    coverUrlFor: (hash) => (hash ? sessions.coverUrlNow(hash) : null),
    saveAllDirty: async ({ resume = true } = {}) => {
      // The desktop shell destroys its window without a pagehide, so teardown is the last chance to record the open tabs.
      // The shell's teardown decides which window a relaunch resumes, overriding the role that focus gave.
      viewer._resumeOwner = resume;
      writeResumeRecord();
      tearingDown = true;
      // Close ingest before saving so pending imports cannot queue search-index updates ahead of dirty tabs.
      ingest?.close();
      await Promise.all(viewer._tabs.map((tab) => saveTabIfDirty(tab, { deferCover: true }).catch(() => { })));
      if (!store || !manifest) return;
      await Promise.race([engine.flush().catch(() => { }), new Promise((resolve) => { setTimeout(resolve, TEARDOWN_FLUSH_MS); })]);
      // Mark unflushed entries stale so the next launch re-indexes them.
      // This lets writeManifest pass { flush: false } instead of blocking teardown on engine.flush().
      const stale = engine.unflushed();
      for (const entry of Object.values(manifest.docs)) if (entry.hash && stale.has(entry.hash)) entry.indexStale = true;
      if (manifestTimer !== null) {
        window.clearTimeout(manifestTimer);
        manifestTimer = null;
      }
      await store.writeManifest(manifest, { flush: false }).catch(() => { });
      // Update covers last so a slow first-page render cannot push sidecar and manifest writes past the desktop shell's teardown timeout.
      let covers = false;
      for (const tab of viewer._tabs) {
        if (!ownsTab(tab) || !tab.libraryHash) continue;
        covers = (await updateCover(tab.libraryHash, tab.doc)) || covers;
      }
      if (covers) await store.writeManifest(manifest, { flush: false }).catch(() => { });
    },
    ...(isLibrary ? {
      syncResume: () => {
        try {
          if (store) resumeStorage.setItem(OPEN_FOLDER_KEY, store.id);
          else resumeStorage.removeItem(OPEN_FOLDER_KEY);
        } catch { /* Storage unavailable. */ }
        writeResumeRecord();
      },
      syncFoldersOpenElsewhere: () => publishFolders(),
    } : {}),
  });
  // Only specs read these getters.
  Object.defineProperty(api, 'ingest', { get: () => ingest });
  Object.defineProperty(api, 'sessions', { get: () => sessions });
  viewer._libraryInstances.push(api);

  // --- Boot ---------------------------------------------------------------

  (async () => {
    if (!isLibrary) {
      activate({ render: false });
      render();
      await openLibrary(/** @type {LibraryStore} */(/** @type {unknown} */ (opts.store)));
      if (destroyed) return;
      const first = opts.initialRelPath;
      const firstEntry = first ? manifest?.docs[first] : null;
      if (first && firstEntry) {
        // The author's first file can sit in a folder, so the view opens on that folder and the selection is in sight.
        currentDir = first.slice(0, Math.max(0, first.lastIndexOf('/')));
        selectedPaths.add(first);
        selAnchor = first;
      }
      render({ revealSelection: true });
      return;
    }
    recentFolders = await LibraryStore.recentFolders();
    if (destroyed) return;
    publishFolders();
    recentFolders.forEach(({ id }) => {
      if (!id) return;
      shell?.getFolderPath?.(id).then((/** @type {any} */ r) => {
        if (!r?.dir || destroyed) return;
        folderDirs.set(id, r.dir);
        publishFolders();
      }).catch(() => { });
    });
    // A launch by file opens only that file, and a folder closed before quitting stays closed.
    let openId = null;
    try { openId = resumeStorage.getItem(OPEN_FOLDER_KEY); } catch { /* Storage unavailable. */ }
    const handle = shell?.launchedWithFile || shell?.freshWindow || !openId ? null : (recentFolders.find((r) => r.id === openId)?.handle ?? null);
    if (handle) {
      const s = await LibraryStore.forHandle(handle);
      if ((await s.permissionState()) === 'granted') {
        if (viewer._tabs.length === 0 && !viewerRestorePending) {
          activate({ render: false });
          render();
        }
        await openLibrary(s, { resumed: true });
        // A restore that reopened nothing, or a folder that would not open, must not leave a bare drop zone.
        if (viewerRestorePending && !destroyed && viewer._tabs.length === 0) {
          if (viewer.dropZone) viewer.dropZone.style.display = '';
          if (!visible) {
            activate({ render: false });
            render();
          }
        }
        return;
      }
    }
    if (viewer._tabs.length === 0) {
      if (viewerRestorePending && viewer.dropZone) viewer.dropZone.style.display = '';
      activate({ render: false });
      render();
    }
  })();

  Object.assign(api, {
    destroy() {
      destroyed = true;
      drag.cancel();
      if (visible) deactivate();
      releaseFolderLock?.();
      releaseFolderLock = null;
      closeCardMenu();
      ingest?.close();
      resetRunState();
      detailsSection.destroy();
      resizeObserver.disconnect();
      bandObserver.disconnect();
      cancelAnimationFrame(bandPlaceRaf);
      cancelAnimationFrame(jobTickRaf);
      fieldObserver.disconnect();
      barObserver.disconnect();
      colsObserver?.disconnect();
      cancelAnimationFrame(colProjectRaf);
      window.clearInterval(autosaveTimer);
      document.removeEventListener('keydown', onNavShortcut, true);
      pathBarObserver.disconnect();
      titleDropdown.destroy();
      colsDropdown.destroy();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('keydown', onFindShortcut, true);
      document.removeEventListener('keydown', onOpenShortcut, true);
      document.removeEventListener('keydown', onSelectAll, true);
      viewer.pdfViewerElem.removeEventListener('input', onInput, true);
      offRecents();
      if (manifestTimer !== null) {
        window.clearTimeout(manifestTimer);
        manifestTimer = null;
        if (store && manifest) store.writeManifest(manifest).catch(() => { });
      }
      sessions.reset();
      results.dispose();
      engine.terminate();
      surface.remove();
      colToggle?.remove();
      viewer.pdfViewerElem.removeEventListener('pointerdown', trackEngagement, true);
      viewer.pdfViewerElem.removeEventListener('focusin', trackEngagement, true);
      barTitle?.remove();
      barControls?.remove();
      if (homeTab && viewer._tabStrip) {
        viewer._tabStrip.removePinnedTab(homeTab);
        viewer._renderTabs();
      }
      openFolderItem?.remove();
      closeFolderItem?.remove();
      pauseItem?.remove();
      recognizeItem?.remove();
      autoToggle?.remove();
      storageItem?.remove();
      sortDropdown.destroy();
      newDropdown.destroy();
      closeMovePicker();
      viewer.pdfViewerElem.removeEventListener('scribe-menu-state-change', syncFolderRows);
      if (ownsEditHooks) viewer.scribe.onAnnotationsEdited = null;
      const at = viewer._libraryInstances.indexOf(api);
      if (at >= 0) viewer._libraryInstances.splice(at, 1);
      if (viewer._returnSurface === api) viewer._returnSurface = null;
    },
  });
  return api;
}

/**
 * Install the document library on `viewer`.
 * @param {import('../basic-viewer/pdf-viewer.js').ScribePDFViewer} viewer
 * @param {{settings?: ?Object}} [options] - `settings` adjusts the search engine's defaults, `ENGINE_DEFAULTS` in searchEngine.js.
 */
export function installLibrary(viewer, { settings = null } = {}) {
  return createLibraryInstance(viewer, {
    kind: 'library', name: 'Library', glyph: FOLDER_TAB_SVG, persistPrefs: true, engineSettings: settings,
  });
}

/**
 * Open a PDF portfolio as a pinned tab listing its embedded files.
 * If that document library entry is already open, focus the existing tab and close `doc`.
 * @param {import('../basic-viewer/pdf-viewer.js').ScribePDFViewer} viewer
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc - Closed when the portfolio tab closes (or immediately if already open).
 * @param {string} name
 * @param {{libraryHash?: string, libraryRelPath?: string, libraryOwner?: number}} [fields]
 * @returns {Promise<LibraryInstance>}
 */
export async function openPortfolio(viewer, doc, name, fields = {}) {
  const twin = fields.libraryHash
    ? viewer._libraryInstances.find((i) => i.kind === 'portfolio' && i.libraryHash === fields.libraryHash && i.libraryOwner === (fields.libraryOwner ?? null))
    : null;
  if (twin) {
    await doc.close().catch(() => { });
    twin.show();
    return twin;
  }
  const store = new PortfolioStore(doc, name);
  const { collection } = doc.attachments;
  const api = createLibraryInstance(viewer, {
    kind: 'portfolio',
    name,
    glyph: PORTFOLIO_TAB_SVG,
    store,
    viewDefault: 'compact',
    showOthersDefault: true,
    persistPrefs: false,
    readOnly: true,
    emptyText: 'This portfolio has no files.',
    initialRelPath: collection?.initial ? store.relPathOfKey(collection.initial) : null,
    libraryHash: fields.libraryHash ?? null,
    libraryOwner: fields.libraryOwner ?? null,
    onClose: () => {
      api.destroy();
      store.dispose();
      doc.close().catch(() => { });
      // Closing a portfolio tab bypasses _closeTab, so restore the displaced view here when no document tabs remain.
      if (viewer._tabs.length === 0) (viewer._returnSurface && viewer._libraryInstances.includes(viewer._returnSurface) ? viewer._returnSurface : viewer._libraryInstances[0])?.emptied();
    },
  });
  return api;
}
