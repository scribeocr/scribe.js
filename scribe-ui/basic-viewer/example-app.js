// Standalone basic-viewer application bootstrap.
// Loaded directly by `index.html` and built on by `electron-entry.js`.
//
// This is not the file to import when embedding a viewer in your own page, since importing it builds a full-screen viewer and writes `globalThis.df`.
// Import `ScribePDFViewer` from `./pdf-viewer.js` and construct it yourself.
import {
  scribe, ScribeViewer, ScribePDFViewer, applyHighlight,
} from './pdf-viewer.js';
import { filesNamedForPdf } from '../js/controls/tools.js';
import { DOCUMENT_LIBRARY, AUTOMATE } from '../devFlags.js';

const pdfViewerContElem = /** @type {HTMLDivElement|null} */(document.getElementById('pdfViewerCont'));

// The library is desktop-only for now, and the shell injects its bridge global before any page script runs, so this reads true by the time the viewer is built.
const inDesktopShell = !!(/** @type {any} */ (window).electronAPI);
// The VS Code extension's build leaves the OCR engine out, and VS Code defines this function before any page script runs.
const inVsCodeWebview = typeof (/** @type {any} */ (globalThis)).acquireVsCodeApi === 'function';

const buildBootstrapViewer = () => {
  if (!pdfViewerContElem) return null;
  if (!pdfViewerContElem.style.width) pdfViewerContElem.style.width = '100%';
  if (!pdfViewerContElem.style.height) {
    // Two assignments: browsers without dvh ignore the second and keep the vh fallback.
    pdfViewerContElem.style.height = '100vh';
    pdfViewerContElem.style.height = '100dvh';
  }
  const v = new ScribePDFViewer(pdfViewerContElem, {
    keyboardScope: 'global', overscrollBehavior: 'contain', beforeUnload: true, comments: true, library: inDesktopShell || DOCUMENT_LIBRARY, automate: AUTOMATE, recognition: !inVsCodeWebview,
  });
  // Expose key modules on `globalThis.df` for debugging and tests. Not part of the public API.
  // Use the module imports/exports instead.
  globalThis.df = {
    scribe,
    ScribeCanvas: ScribeViewer,
    applyHighlight,
    pdfViewer: v,
  };
  return v;
};

/** @type {ScribePDFViewer|null} */
const pdfViewer = buildBootstrapViewer();

// Add file name to title in desktop app only.
// For the web app, a document-specific title would be included in the browser history, despite being unable to open the file.
if (inDesktopShell || /** @type {any} */ (window).__TAURI__) {
  pdfViewerContElem?.addEventListener('scribe-active-doc-change', (e) => {
    const name = /** @type {CustomEvent} */ (e).detail?.name;
    document.title = name ? `${name} — 21 Viewer` : '21 Viewer';
  });
}

// A deploy renames every chunk, so a page opened before it can no longer load the pieces it has not used yet.
// Vite's preload helper reports that failure through this event, which the unbundled dev app never fires.
let outdatedToastAt = 0;
window.addEventListener('vite:preloadError', () => {
  if (!pdfViewer || Date.now() - outdatedToastAt < 8000) return;
  outdatedToastAt = Date.now();
  pdfViewer._showToast('This page is out of date — reload to keep using it.', { actionLabel: 'Reload', onAction: () => window.location.reload() });
});

/**
 * Bring the tab open from `file` forward and turn it to `page`.
 * @param {ScribePDFViewer} viewer
 * @param {string} file - The path the tab was opened from.
 * @param {?number} page - 0-based page to show, or null to keep the tab's page.
 * @returns {Promise<boolean>} Whether a tab was open from the file.
 */
async function bringTabForward(viewer, file, page) {
  const openTab = viewer._tabs.find((t) => t.filePath === file);
  if (!openTab) return false;
  await viewer._activateTab(viewer._tabs.indexOf(openTab));
  viewer._setActiveGroup(openTab.group || 0);
  const shown = viewer._viewerShowing(openTab.doc) ?? viewer.scribe;
  if (page != null && shown.state.cp.n !== page) await shown.displayPage(page, true, false);
  return true;
}

/**
 * Open `file` in a tab, or bring its tab forward if it is already open.
 * @param {string} file - Absolute path used to match later loads of the same file.
 * @param {?number} page - 0-based page index to show.
 *   When null, a new tab opens at its first page and an already-open tab keeps its current page.
 * @param {(file: string) => Promise<{buffer: ArrayBuffer | Uint8Array, name: string}>} readFileFn
 * @param {{onOpenFailed?: (name: string, err: unknown) => void}} [options] - `onOpenFailed` is called in place of the viewer's toast when the file's bytes could not be opened.
 */
async function handleLoadFile(file, page, readFileFn, { onOpenFailed } = {}) {
  if (!pdfViewer) throw new Error('handleLoadFile requires the auto-instantiated viewer. Use ScribePDFViewer + openFiles directly when embedding.');
  if (pdfViewer.dropZone) pdfViewer.dropZone.style.display = 'none';
  if (await bringTabForward(pdfViewer, file, page)) return;
  const { buffer, name } = await readFileFn(file);
  // The type decides how the viewer opens the file, so a .scribe session file must not be labeled a PDF.
  const fileObj = new File([buffer], name, { type: /\.pdf$/i.test(name) ? 'application/pdf' : '' });
  const [tab] = await pdfViewer.openFiles([fileObj], { onOpenFailed, initialPage: page ?? 0 });
  // The user can copy the tab into the document library while openFiles awaits textReady.
  // Leave filePath unset then so reopening the original file does not activate the document library copy.
  if (tab && tab.libraryOwner == null) tab.filePath = file;
}

/**
 * A file a desktop shell picked or was asked to open, as its main process describes it.
 * @typedef {{id: number, file: string, name: string, page: ?number}} ShellFile
 */

/** @param {string} name */
const isShellDoc = (name) => /\.(pdf|scribe)$/i.test(name);

/**
 * Bring forward already-open tabs for standalone documents in `files` and split them from the rest.
 * A PDF paired with a matching sidecar stays in `left` so it reopens with that sidecar.
 * @template {ShellFile} T
 * @param {ScribePDFViewer} viewer
 * @param {T[]} files
 * @returns {Promise<{shown: T[], left: T[]}>}
 */
async function splitShellFiles(viewer, files) {
  const names = files.map((f) => f.name);
  /** @type {T[]} */
  const shown = [];
  /** @type {T[]} */
  const left = [];
  for (const f of files) {
    const named = /\.pdf$/i.test(f.name) ? filesNamedForPdf(f.name, names) : null;
    const alone = isShellDoc(f.name) && !(named && (named.ocrFiles.length > 0 || named.scribeFiles.length > 0));
    if (alone && await bringTabForward(viewer, f.file, f.page)) shown.push(f);
    else left.push(f);
  }
  return { shown, left };
}

/**
 * Bring forward already-open tabs for a desktop shell's file offer and report which offered files still need to be read.
 * @param {{files: ShellFile[]}} offer
 * @returns {Promise<{want: number[], shown: number[]}>} The ids to read and the ids brought forward, each in offer order.
 */
async function offerShellFiles({ files }) {
  if (!pdfViewer) throw new Error('offerShellFiles requires the auto-instantiated viewer.');
  const { shown, left } = await splitShellFiles(pdfViewer, files);
  return { want: left.map((f) => f.id), shown: shown.map((f) => f.id) };
}

/**
 * Open the files a desktop shell read for one offer and report which succeeded or failed.
 * @param {Array<ShellFile & {bytes: ArrayBuffer | Uint8Array}>} files
 * @param {(opened: number[], failed: number[]) => void} report - Called once before document text loads, with opened (or brought-forward) and failed `.pdf`/`.scribe` ids.
 */
async function loadShellFiles(files, report) {
  if (!pdfViewer) throw new Error('loadShellFiles requires the auto-instantiated viewer.');
  if (pdfViewer.dropZone) pdfViewer.dropZone.style.display = 'none';
  // Re-check because another open of the same path may have finished while the shell was reading these files.
  const { shown, left } = await splitShellFiles(pdfViewer, files);
  const openedIds = shown.filter((f) => isShellDoc(f.name)).map((f) => f.id);
  if (left.length === 0) {
    report(openedIds, []);
    return;
  }
  const byFile = new Map(left.map((f) => [new File([f.bytes], f.name, { type: /\.pdf$/i.test(f.name) ? 'application/pdf' : '' }), f]));
  await pdfViewer.openFiles([...byFile.keys()], {
    initialPage: left[0].page ?? 0,
    onOutcome: ({ opened, failed }) => {
      for (const { file, tab } of opened) {
        const entry = file && byFile.get(file);
        if (!entry || !isShellDoc(entry.name)) continue;
        // Copying a tab into the document library clears tab.filePath, so setting it here before text loads is safe.
        if (tab && tab.libraryOwner == null) tab.filePath = entry.file;
        openedIds.push(entry.id);
      }
      const failedIds = [];
      for (const file of failed) {
        const entry = byFile.get(file);
        if (entry && isShellDoc(entry.name)) failedIds.push(entry.id);
      }
      report(openedIds, failedIds);
    },
  });
}

async function handleHighlights(highlights) {
  if (!pdfViewer) throw new Error('handleHighlights requires the auto-instantiated viewer.');
  const sv = pdfViewer.scribe;
  if (sv.doc) await sv.doc.textReady;
  for (const highlight of highlights) {
    const pageNum = highlight.page;
    const page = sv.doc.getPage(pageNum);
    if (!page) continue;

    const lines = highlight.lines;
    if (!lines || lines.length === 0) continue;

    if (sv.state.cp.n !== pageNum) {
      await sv.displayPage(pageNum, true, false);
    }

    const allWords = sv.getUiWords();
    const matchedWords = [];

    for (let i = 0; i < lines.length; i++) {
      const lineNum = lines[i];
      const line = page.lines[lineNum];
      if (!line) continue;

      let lineUiWords = allWords.filter((kw) => line.words.includes(kw.word));

      if (i === 0 && highlight.startText) {
        const startIdx = lineUiWords.findIndex((kw) => kw.word.text.includes(highlight.startText));
        if (startIdx >= 0) lineUiWords = lineUiWords.slice(startIdx);
      }

      if (i === lines.length - 1 && highlight.endText) {
        const endIdx = lineUiWords.findIndex((kw) => kw.word.text.includes(highlight.endText));
        if (endIdx >= 0) lineUiWords = lineUiWords.slice(0, endIdx + 1);
      }

      matchedWords.push(...lineUiWords);
    }

    if (matchedWords.length > 0) {
      applyHighlight(sv, matchedWords, highlight.color || '#ffe93b', highlight.opacity || 0.4);
    }
  }
}

export {
  scribe, ScribeViewer, applyHighlight, pdfViewer, ScribePDFViewer, handleLoadFile, handleHighlights, offerShellFiles, loadShellFiles,
};
