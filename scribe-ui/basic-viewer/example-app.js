// Standalone basic-viewer application bootstrap.
// Loaded directly by `index.html` and built on by `electron-entry.js`.
//
// This is not the file to import when embedding a viewer in your own page, since importing it builds a full-screen viewer and writes `globalThis.df`.
// Import `ScribePDFViewer` from `./pdf-viewer.js` and construct it yourself.
import {
  scribe, ScribeViewer, ScribePDFViewer, applyHighlight,
} from './pdf-viewer.js';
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
    keyboardScope: 'global', comments: true, library: inDesktopShell || DOCUMENT_LIBRARY, automate: AUTOMATE, recognition: !inVsCodeWebview,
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
 * Open `file` in a tab, or bring its tab forward if it is already open.
 * @param {string} file - Absolute path used to match later loads of the same file.
 * @param {?number} page - 0-based page index to show.
 *   When null, a new tab opens at its first page and an already-open tab keeps its current page.
 * @param {(file: string) => Promise<{buffer: ArrayBuffer | Uint8Array, name: string}>} readFileFn
 * @param {{onOpenFailed?: (name: string) => void}} [options] - `onOpenFailed` is called in place of the viewer's toast when the file's bytes could not be opened.
 */
async function handleLoadFile(file, page, readFileFn, { onOpenFailed } = {}) {
  if (!pdfViewer) throw new Error('handleLoadFile requires the auto-instantiated viewer. Use ScribePDFViewer + openFiles directly when embedding.');
  if (pdfViewer.dropZone) pdfViewer.dropZone.style.display = 'none';

  const openTab = pdfViewer._tabs.find((t) => t.filePath === file);
  if (openTab) {
    await pdfViewer._activateTab(pdfViewer._tabs.indexOf(openTab));
    pdfViewer._setActiveGroup(openTab.group || 0);
    const shown = pdfViewer._viewerShowing(openTab.doc) ?? pdfViewer.scribe;
    if (page != null && shown.state.cp.n !== page) await shown.displayPage(page, true, false);
    return;
  }
  const { buffer, name } = await readFileFn(file);
  // The type decides how the viewer opens the file, so a .scribe session file must not be labeled a PDF.
  const fileObj = new File([buffer], name, { type: /\.pdf$/i.test(name) ? 'application/pdf' : '' });
  const [tab] = await pdfViewer.openFiles([fileObj], { onOpenFailed, initialPage: page ?? 0 });
  // The user can copy the tab into the document library while openFiles awaits textReady.
  // Leave filePath unset then so reopening the original file does not activate the document library copy.
  if (tab && tab.libraryOwner == null) tab.filePath = file;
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
  scribe, ScribeViewer, applyHighlight, pdfViewer, ScribePDFViewer, handleLoadFile, handleHighlights,
};
