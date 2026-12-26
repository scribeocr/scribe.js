// eslint-disable-next-line import/no-cycle
import { ScribeViewer } from '../viewer.js';
import scribe from '../../scribe.js';
import { UiText, UiOcrWord } from './viewerWordObjects.js';
import { nativeTextForPage } from '../../js/textEdits.js';
import { readingsListKey } from './viewerReadings.js';
import { IS_MAC } from './platform.js';
import {
  deleteSelectedWord, modifySelectedWordBbox, modifySelectedWordStyle,
} from './viewerModifySelectedWords.js';

/**
 * Bring a stepped-to word into view without ever scrolling back toward the word the step left.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {UiOcrWord} kw
 * @param {?UiOcrWord} [from] - The word the step leaves, or null when nothing was selected.
 */
const scrollIntoView = (viewer, kw, from = null) => {
  // Words on one line differ in height, so a difference smaller than a word's height is no travel at all.
  let travel = 0;
  if (from && !from._destroyed) {
    const a = from.getClientRect();
    const b = kw.getClientRect();
    const dy = (b.y + b.height / 2) - (a.y + a.height / 2);
    if (Math.abs(dy) >= Math.min(a.height, b.height)) travel = Math.sign(dy);
  }
  if (viewer.proofFollow) { viewer.proofFollow(kw, travel); return; }
  viewer.scrollToWord(kw, { glide: true, ifNeeded: true, travel });
};

/**
 * Moves the selection to the next word in the text, using the internal logical ordering of the words.
 * This is different from `selectRightWord`, which selects the word to the visual right of the current selection.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function selectNextWord(viewer) {
  const _viewer = viewer || ScribeViewer.getDefault();
  const edited = UiText.inputWord instanceof UiOcrWord ? UiText.inputWord : null;
  if (UiText.inputRemove) UiText.inputRemove();
  const words = _viewer.getUiWords();
  const selectedWords = _viewer.CanvasSelection.getUiWords();
  const selectedWord = selectedWords.length === 1 ? selectedWords[0] : edited;
  if (!selectedWord) return;
  let nextWord;
  const selectedWordIndex = selectedWord.word.line.words.findIndex((word) => word.id === selectedWord.word.id);
  if (selectedWordIndex + 1 < selectedWord.word.line.words.length) {
    nextWord = selectedWord.word.line.words[selectedWordIndex + 1];
  } else {
    const nextLine = scribe.utils.ocr.getNextLine(selectedWord.word.line);
    if (nextLine) {
      nextWord = nextLine.words[0];
    }
  }

  if (nextWord) {
    _viewer.destroyControls(true);
    const nextUiWord = words.filter((x) => x.word.id === nextWord.id)[0];
    scrollIntoView(_viewer, nextUiWord, selectedWord);
    _viewer.CanvasSelection.addWords(nextUiWord);
    UiOcrWord.addControls(nextUiWord);
    nextUiWord.select();
    UiOcrWord.updateUI();
  }
}

/**
 * Moves the selection to the previous word in the text, using the internal logical ordering of the words.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function selectPrevWord(viewer) {
  const _viewer = viewer || ScribeViewer.getDefault();
  const edited = UiText.inputWord instanceof UiOcrWord ? UiText.inputWord : null;
  if (UiText.inputRemove) UiText.inputRemove();
  const words = _viewer.getUiWords();
  const selectedWords = _viewer.CanvasSelection.getUiWords();
  const selectedWord = selectedWords.length === 1 ? selectedWords[0] : edited;
  if (!selectedWord) return;
  let prevWord;
  const selectedWordIndex = selectedWord.word.line.words.findIndex((word) => word.id === selectedWord.word.id);
  if (selectedWordIndex - 1 >= 0) {
    prevWord = selectedWord.word.line.words[selectedWordIndex - 1];
  } else {
    const prevLine = scribe.utils.ocr.getPrevLine(selectedWord.word.line);
    if (prevLine) {
      prevWord = prevLine.words[prevLine.words.length - 1];
    }
  }

  if (prevWord) {
    _viewer.destroyControls(true);
    const prevUiWord = words.filter((x) => x.word.id === prevWord.id)[0];
    scrollIntoView(_viewer, prevUiWord, selectedWord);
    _viewer.CanvasSelection.addWords(prevUiWord);
    UiOcrWord.addControls(prevUiWord);
    prevUiWord.select();
    UiOcrWord.updateUI();
  }
}

/**
 * Cached positions of words to check, keyed by clean page record.
 * @type {WeakMap<object, {thresh: number, places: Array<number>}>}
 */
const toCheckOfRecord = new WeakMap();

/**
 * Return the positions of words to check in proofreading on each page, in reading order.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @returns {Array<Array<number>>} One array per page of `lineIndex * 65536 + wordIndex` positions for non-empty words with confidence at or below `confThreshHigh`.
 */
export function wordsToCheck(doc) {
  const thresh = scribe.ScribeDoc.defaults.confThreshHigh;
  /** @type {Array<Array<number>>} */
  const lists = [];
  const pageCount = doc.pageStore.slotCount();
  for (let n = 0; n < pageCount; n++) {
    const record = doc.pageStore.cleanRecord(n);
    const known = record && toCheckOfRecord.get(record);
    if (known && known.thresh === thresh) {
      lists.push(known.places);
      continue;
    }
    /** @type {Array<number>} */
    const places = [];
    const page = doc.pageStore.readOnlyPage(n);
    if (page) {
      page.lines.forEach((line, li) => {
        line.words.forEach((word, wi) => { if (word.text && word.conf <= thresh) places.push(li * 65536 + wi); });
      });
    }
    if (record) toCheckOfRecord.set(record, { thresh, places });
    lists.push(places);
  }
  return lists;
}

/**
 * Select the next or previous word to check.
 * The search starts from the selected word, or from the current page when nothing is selected, and wraps at the ends.
 * A target on another page shows that page first.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {1|-1} dir
 */
export async function selectNextToCheck(viewer, dir) {
  const _viewer = viewer || ScribeViewer.getDefault();
  if (!_viewer.doc) return;
  // Commit any open word edit before building the list, because a text change raises the word's confidence to 100 and removes it from wordsToCheck.
  const edited = UiText.inputWord instanceof UiOcrWord ? UiText.inputWord : null;
  if (UiText.inputRemove) UiText.inputRemove();
  const lists = wordsToCheck(_viewer.doc);
  if (!lists.some((list) => list.length > 0)) return;
  const selected = _viewer.CanvasSelection.getUiWords();
  // Taken before the deselect below empties the selection's own array.
  const from = selected.length === 1 ? selected[0] : edited;
  let n = _viewer.state.cp.n;
  let k = dir > 0 ? 0 : (lists[n] || []).length - 1;
  if (from) {
    const { line } = from.word;
    n = line.page.n;
    const place = line.page.lines.indexOf(line) * 65536 + line.words.indexOf(from.word);
    const list = lists[n] || [];
    const after = list.findIndex((x) => x > place);
    k = dir > 0 ? (after < 0 ? list.length : after) : list.filter((x) => x < place).length - 1;
  }
  for (let hops = 0; hops < lists.length && (k < 0 || k >= (lists[n] || []).length); hops++) {
    n = (n + dir + lists.length) % lists.length;
    k = dir > 0 ? 0 : lists[n].length - 1;
  }
  const place = lists[n][k];
  if (n !== _viewer.state.cp.n) await _viewer.displayPage(n, true, false);
  const target = _viewer.doc.pageStore.readOnlyPage(n)?.lines[Math.floor(place / 65536)]?.words[place % 65536];
  const ui = target && _viewer.getUiWords().find((x) => x.word === target);
  if (!ui) return;
  _viewer.destroyControls(true);
  scrollIntoView(_viewer, ui, from);
  _viewer.CanvasSelection.addWords(ui);
  UiOcrWord.addControls(ui);
  ui.select();
  UiOcrWord.updateUI();
}

/**
 * Selects the word to the visual right of the current selection.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {boolean} selectMultiple
 */
export function selectRightWord(viewer, selectMultiple = false) {
  const _viewer = viewer || ScribeViewer.getDefault();
  const words = _viewer.getUiWords();
  let selectedWord;
  if (selectMultiple) {
    const selectedWords = _viewer.CanvasSelection.getUiWords();
    if (selectedWords.length === 0) return;
    selectedWords.sort((a, b) => a.x() - b.x());
    selectedWord = selectedWords[selectedWords.length - 1];
  } else {
    if (!_viewer.CanvasSelection.selectedWordFirst) return;
    selectedWord = _viewer.CanvasSelection.selectedWordFirst;
  }

  const eligible = (w) => !_viewer.proofreadEditing || !nativeTextForPage(_viewer.doc, w.line.page)[w.id];
  const selectedWordIndex = selectedWord.word.line.words.findIndex((word) => word.id === selectedWord.word.id);
  let rightWord = selectedWord.word.line.words.slice(selectedWordIndex + 1).find(eligible);
  if (!rightWord) {
    /** @type {?OcrLine} */
    let rightLine = null;
    for (let i = 0; i < selectedWord.word.line.page.lines.length; i++) {
      if (selectedWord.word.line.page.lines[i].bbox.left > selectedWord.word.line.bbox.right
                && selectedWord.word.line.page.lines[i].bbox.top < selectedWord.word.bbox.bottom
                && selectedWord.word.line.page.lines[i].bbox.bottom > selectedWord.word.bbox.top) {
        if (!rightLine || selectedWord.word.line.page.lines[i].bbox.left < rightLine.bbox.left) {
          rightLine = selectedWord.word.line.page.lines[i];
        }
      }
    }
    if (rightLine) rightWord = rightLine.words.find(eligible);
  }

  if (rightWord) {
    _viewer.destroyControls(!selectMultiple);
    const nextUiWord = words.filter((x) => x.word.id === rightWord.id)[0];
    scrollIntoView(_viewer, nextUiWord, selectedWord);
    nextUiWord.select();
    _viewer.CanvasSelection.addWords(nextUiWord);
    if (!selectMultiple) {
      UiOcrWord.addControls(nextUiWord);
    }
    UiOcrWord.updateUI();
  }
}

/**
 * Selects the word to the visual left of the current selection.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {boolean} selectMultiple
 */
export function selectLeftWord(viewer, selectMultiple = false) {
  const _viewer = viewer || ScribeViewer.getDefault();
  const words = _viewer.getUiWords();

  let selectedWord;
  if (selectMultiple) {
    const selectedWords = _viewer.CanvasSelection.getUiWords();
    if (selectedWords.length === 0) return;
    selectedWords.sort((a, b) => a.x() - b.x());
    selectedWord = selectedWords[0];
  } else {
    if (!_viewer.CanvasSelection.selectedWordFirst) return;
    selectedWord = _viewer.CanvasSelection.selectedWordFirst;
  }

  const eligible = (w) => !_viewer.proofreadEditing || !nativeTextForPage(_viewer.doc, w.line.page)[w.id];
  const selectedWordIndex = selectedWord.word.line.words.findIndex((word) => word.id === selectedWord.word.id);
  let leftWord = selectedWord.word.line.words.slice(0, selectedWordIndex).reverse().find(eligible);
  if (!leftWord) {
    /** @type {?OcrLine} */
    let leftLine = null;
    for (let i = 0; i < selectedWord.word.line.page.lines.length; i++) {
      if (selectedWord.word.line.page.lines[i].bbox.right < selectedWord.word.line.bbox.left
                && selectedWord.word.line.page.lines[i].bbox.top < selectedWord.word.bbox.bottom
                && selectedWord.word.line.page.lines[i].bbox.bottom > selectedWord.word.bbox.top) {
        if (!leftLine || selectedWord.word.line.page.lines[i].bbox.right > leftLine.bbox.right) {
          leftLine = selectedWord.word.line.page.lines[i];
        }
      }
    }
    if (leftLine) leftWord = [...leftLine.words].reverse().find(eligible);
  }

  if (leftWord) {
    _viewer.destroyControls(!selectMultiple);
    const nextUiWord = words.filter((x) => x.word.id === leftWord.id)[0];
    scrollIntoView(_viewer, nextUiWord, selectedWord);
    nextUiWord.select();
    _viewer.CanvasSelection.addWords(nextUiWord);
    if (!selectMultiple) {
      UiOcrWord.addControls(nextUiWord);
    }
    UiOcrWord.updateUI();
  }
}

/**
 * Selects the word visually above the current selection.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function selectAboveWord(viewer) {
  const _viewer = viewer || ScribeViewer.getDefault();
  const words = _viewer.getUiWords();
  const selectedWords = _viewer.CanvasSelection.getUiWords();
  if (selectedWords.length === 0) return;
  const selectedWord = selectedWords[0];
  const line = selectedWord.word.line;
  let prevLine = scribe.utils.ocr.getPrevLine(line);
  while (prevLine && !(prevLine.bbox.top < selectedWord.word.bbox.top && prevLine.bbox.left < selectedWord.word.bbox.right
        && prevLine.bbox.right > selectedWord.word.bbox.left)) {
    prevLine = scribe.utils.ocr.getPrevLine(prevLine);
  }
  if (!prevLine) return;
  const candidates = prevLine.words.filter((w) => !_viewer.proofreadEditing || !nativeTextForPage(_viewer.doc, w.line.page)[w.id]);
  if (!candidates.length) return;
  const selectedWordCenter = (selectedWord.word.bbox.right + selectedWord.word.bbox.left) / 2;
  let bestDist = 5000;
  let aboveWord = candidates[0];
  for (const word of candidates) {
    const wordCenter = (word.bbox.right + word.bbox.left) / 2;
    const dist = Math.abs(selectedWordCenter - wordCenter);
    if (dist < bestDist) {
      bestDist = dist;
      aboveWord = word;
    } else {
      break;
    }
  }

  if (aboveWord) {
    _viewer.destroyControls(true);
    const aboveUiWord = words.filter((x) => x.word.id === aboveWord.id)[0];
    scrollIntoView(_viewer, aboveUiWord, selectedWord);
    aboveUiWord.select();
    _viewer.CanvasSelection.addWords(aboveUiWord);
    UiOcrWord.addControls(aboveUiWord);
    UiOcrWord.updateUI();
  }
}

/**
 * Selects the word visually below the current selection.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function selectBelowWord(viewer) {
  const _viewer = viewer || ScribeViewer.getDefault();
  const words = _viewer.getUiWords();
  const selectedWords = _viewer.CanvasSelection.getUiWords();
  if (selectedWords.length === 0) return;
  const selectedWord = selectedWords[0];
  const line = selectedWord.word.line;
  let nextLine = scribe.utils.ocr.getNextLine(line);
  while (nextLine && !(nextLine.bbox.bottom > selectedWord.word.bbox.bottom && nextLine.bbox.left < selectedWord.word.bbox.right
        && nextLine.bbox.right > selectedWord.word.bbox.left)) {
    nextLine = scribe.utils.ocr.getNextLine(nextLine);
  }
  if (!nextLine) return;
  const candidates = nextLine.words.filter((w) => !_viewer.proofreadEditing || !nativeTextForPage(_viewer.doc, w.line.page)[w.id]);
  if (!candidates.length) return;
  const selectedWordCenter = (selectedWord.word.bbox.right + selectedWord.word.bbox.left) / 2;
  let bestDist = 5000;
  let belowWord = candidates[0];
  for (const word of candidates) {
    const wordCenter = (word.bbox.right + word.bbox.left) / 2;
    const dist = Math.abs(selectedWordCenter - wordCenter);
    if (dist < bestDist) {
      bestDist = dist;
      belowWord = word;
    } else {
      break;
    }
  }

  if (belowWord) {
    _viewer.destroyControls(true);
    const belowUiWord = words.filter((x) => x.word.id === belowWord.id)[0];
    scrollIntoView(_viewer, belowUiWord, selectedWord);
    belowUiWord.select();
    _viewer.CanvasSelection.addWords(belowUiWord);
    UiOcrWord.addControls(belowUiWord);
    UiOcrWord.updateUI();
  }
}

/**
 * Maps from generic `KeyboardEvent` when user presses a key to the appropriate action.
 * Routes to the currently-active viewer (last interacted with). For the static-API entry point,
 * call `handleKeyboardEvent(undefined, event)` and the default viewer is used.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 */
export function handleKeyboardEvent(viewer, event) {
  const _viewer = viewer || ScribeViewer.getActiveViewer() || ScribeViewer.getDefault();
  if (!_viewer) return;
  const activeElem = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // The scan peek is Ctrl+Space, plus Option+Space on a Mac, where macOS claims Ctrl+Space for switching input sources.
  // Alt+Space stays unbound on other platforms, where Windows opens the window menu on it.
  // With Option held a Mac reports the key as a non-breaking space, so the physical key is checked too.
  const peekChord = (event.ctrlKey || (IS_MAC && event.altKey))
    && (event.code === 'Space' || event.key === ' ' || event.key === '\u00a0');
  // Handle zoom shortcuts before the text-field guard below so they still work while an input has focus.
  const zoomIn = ['+', '=', '×'].includes(event.key);
  const zoomOut = ['-', '_', '–'].includes(event.key);
  if ((event.ctrlKey || event.metaKey) && !event.altKey && _viewer.doc?.pageMetrics?.length > 0
    && (zoomIn || zoomOut || (event.key === '0' && _viewer.resetZoom))) {
    if (zoomIn || zoomOut) _viewer.zoom(zoomIn ? 1.1 : 0.9);
    else _viewer.resetZoom();
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  // Let scan peek through from the word editor so Option+Space on macOS does not type a non-breaking space into the word.
  // Let Tab through from the word editor so the Tab branch below commits and steps, preventing the browser from moving focus out of the document.
  if (activeElem && !((peekChord || event.key === 'Tab') && activeElem === UiText.input) && (activeElem instanceof HTMLInputElement
    || activeElem instanceof HTMLTextAreaElement
    || activeElem.isContentEditable)) return;
  if (activeElem && activeElem instanceof HTMLSelectElement
    && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;

  const selectedWords = _viewer.CanvasSelection.getUiWords();

  // A viewer-only app with nothing recorded leaves Ctrl+Z to the browser, so the host page's own undo still works.
  {
    const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y')) {
      const history = _viewer.doc?.docHistory;
      if (_viewer.opt.enablePageEditing || (history && (history.canUndo || history.canRedo))) {
        if (key === 'y' || event.shiftKey) _viewer.redo(); else _viewer.undo();
        event.preventDefault();
        event.stopPropagation();
        _viewer.interactionCallback(event);
      }
      return;
    }
  }

  // Proof mode's readings list takes a digit (apply that reading) or Escape (hide it) while it is showing.
  if (readingsListKey(_viewer, event)) {
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'PageUp') {
    _viewer.displayPage(_viewer.rowStep(_viewer.state.cp.n, -1), true, false);
    event.preventDefault();
    return;
  }

  if (event.key === 'PageDown') {
    _viewer.displayPage(_viewer.rowStep(_viewer.state.cp.n, 1), true, false);
    event.preventDefault();
    return;
  }

  if (((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') && _viewer.state.layoutMode && !_viewer.state.tablePreview) {
    const column = _viewer.CanvasSelection.getUiDataColumns()[0];
    if (column?.el) {
      const r = column.el.getBoundingClientRect();
      column.el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: r.left + 8, clientY: r.top + 8, button: 2,
      }));
      event.preventDefault();
      return;
    }
  }

  // With no words selected, arrows pan the view; with a selection they drive the word move/resize verbs below.
  // In the table preview the arrows belong to the cell selection instead, handled by the tool itself.
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    && !UiText.input && selectedWords.length === 0 && !_viewer.state.tablePreview
    && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
    const step = 40;
    let deltaX = 0;
    let deltaY = 0;
    if (event.key === 'ArrowLeft') deltaX = step;
    else if (event.key === 'ArrowRight') deltaX = -step;
    else if (event.key === 'ArrowUp') deltaY = step;
    else deltaY = -step;
    _viewer.pan({ deltaX, deltaY });
    event.preventDefault();
    return;
  }

  if (event.key === 'Tab') {
    if (activeElem && activeElem.closest('.scribe-field')) return;
    if (_viewer.proofreadEditing) {
      selectNextToCheck(_viewer, event.shiftKey ? -1 : 1);
    } else if (event.shiftKey) {
      selectPrevWord(_viewer);
    } else {
      selectNextWord(_viewer);
    }
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'ArrowRight' && !UiText.input && selectedWords.length > 0) {
    if (event.ctrlKey || event.metaKey) {
      if (event.altKey) {
        modifySelectedWordBbox(_viewer, 'right', 1);
      } else {
        modifySelectedWordBbox(_viewer, 'left', 1);
      }
    } else {
      selectRightWord(_viewer, event.shiftKey);
    }

    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (peekChord) {
    event.preventDefault();
    event.stopPropagation();
    // A held chord repeats its keydown, which must neither restart the peek nor type into the word.
    if (_viewer.textOverlayHidden) return;
    _viewer.textOverlayHidden = true;
    // Hide every text/overlay group (both use the `scribe-group` class) to reveal the raster underneath.
    _viewer.zoomLayer.querySelectorAll('.scribe-group').forEach((g) => { /** @type {HTMLElement} */ (g).style.display = 'none'; });
    if (_viewer.proofTextOnly) _viewer.elem.classList.add('scribe-proof-peek');
    const opacityOrig = UiText.input ? UiText.input.style.opacity : '0.8';
    if (UiText.input) UiText.input.style.opacity = '0';
    // Hiding the text layer blurs the word-edit box inside it, so the box gets its focus and caret back on release.
    const editBox = activeElem && activeElem === UiText.input ? activeElem : null;
    const sel = window.getSelection();
    const caret = editBox && sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
    _viewer.interactionCallback(event);

    const handleKeyUp = (keyupEvent) => {
      if (['Control', 'Alt', ' ', '\u00a0'].includes(keyupEvent.key) || keyupEvent.code === 'Space') {
        _viewer.zoomLayer.querySelectorAll('.scribe-group').forEach((g) => { /** @type {HTMLElement} */ (g).style.display = ''; });
        _viewer.elem.classList.remove('scribe-proof-peek');
        if (UiText.input) UiText.input.style.opacity = opacityOrig;
        if (editBox && editBox === UiText.input && editBox.isConnected) {
          editBox.focus({ preventScroll: true });
          if (caret && sel) {
            sel.removeAllRanges();
            sel.addRange(caret);
          }
        }
        document.removeEventListener('keyup', handleKeyUp);
        _viewer.textOverlayHidden = false;
      }
    };

    document.addEventListener('keyup', handleKeyUp);
    return;
  }

  if (event.key === 'ArrowLeft' && !UiText.input && selectedWords.length > 0) {
    if (event.ctrlKey || event.metaKey) {
      if (event.altKey) {
        modifySelectedWordBbox(_viewer, 'right', -1);
      } else {
        modifySelectedWordBbox(_viewer, 'left', -1);
      }
    } else {
      selectLeftWord(_viewer, event.shiftKey);
    }
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'ArrowUp' && selectedWords.length > 0) {
    selectAboveWord(_viewer);
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'ArrowDown' && selectedWords.length > 0) {
    selectBelowWord(_viewer);
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'Enter' && !UiText.input) {
    if (selectedWords.length !== 1) return;
    const selectedWord = selectedWords[0];
    if (!_viewer.proofreadEditing || nativeTextForPage(_viewer.doc, selectedWord.word.line.page)[selectedWord.word.id]) return;
    const pos = event.altKey ? -1 : 0;
    UiText.addTextInput(selectedWord, pos);
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'i' && (event.ctrlKey || event.metaKey) && selectedWords.length > 0) {
    modifySelectedWordStyle(_viewer, {
      italic: !selectedWords[0].word.style.italic,
    });
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'b' && (event.ctrlKey || event.metaKey) && selectedWords.length > 0) {
    modifySelectedWordStyle(_viewer, {
      bold: !selectedWords[0].word.style.bold,
    });
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.key === 'u' && (event.ctrlKey || event.metaKey) && selectedWords.length > 0) {
    modifySelectedWordStyle(_viewer, {
      underline: !selectedWords[0].word.style.underline,
    });
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  // A Mac keyboard's Delete key reports Backspace.
  // On other platforms Backspace is excluded because the deletion cannot be undone.
  if ((event.key === 'Delete' || (IS_MAC && event.key === 'Backspace')) && selectedWords.length > 0) {
    deleteSelectedWord(_viewer);
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.altKey && ['+', '=', '×'].includes(event.key) && !UiText.input && selectedWords.length > 0) {
    const fontSize = selectedWords[0].fontSize + 1;
    modifySelectedWordStyle(_viewer, {
      size: fontSize,
    });
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
    return;
  }

  if (event.altKey && ['-', '_', '–'].includes(event.key) && !UiText.input && selectedWords.length > 0) {
    const fontSize = selectedWords[0].fontSize - 1;
    modifySelectedWordStyle(_viewer, {
      size: fontSize,
    });
    event.preventDefault();
    event.stopPropagation();
    _viewer.interactionCallback(event);
  }
}
