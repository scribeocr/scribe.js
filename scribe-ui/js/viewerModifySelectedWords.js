import scribe from '../../scribe.js';
import { getDefault } from './viewerRegistry.js';
import { UiText, UiOcrWord } from './viewerWordObjects.js';
import { invalidateFillTargets } from './viewerFillSign.js';

/** @param {import('../viewer.js').ScribeViewer} viewer */
export function deleteSelectedWord(viewer) {
  const _viewer = viewer || getDefault();
  const selectedObjects = _viewer.CanvasSelection.getUiWords();
  const selectedN = selectedObjects.length;
  if (!_viewer._checkWordsCurrent(selectedObjects)) return;

  /** @type {Object<string, Array<string>>} */
  const selectedIds = {};
  for (let i = 0; i < selectedN; i++) {
    const wordIdI = selectedObjects[i].word.id;
    const n = selectedObjects[i].word.line.page.n;
    if (!selectedIds[n]) selectedIds[n] = [];
    selectedIds[n].push(wordIdI);
    selectedObjects[i].destroy();
  }

  _viewer.doc.editWords(Object.keys(selectedIds).map(Number), selectedN === 1 ? 'Deleted word' : 'Deleted words', () => {
    for (const [n, ids] of Object.entries(selectedIds)) {
      scribe.utils.ocr.deletePageWords(_viewer.doc.getPage(Number(n)), ids);
    }
  });

  const pages = Object.keys(selectedIds).map(Number);
  for (const n of pages) invalidateFillTargets(_viewer, n);
  // Clear any selection on an edited page instead of redrawing it, since deleting words shifts character offsets onto different text.
  const textSel = _viewer.textSel;
  if (textSel) {
    for (const n of pages) {
      textSel.invalidatePage(n);
      _viewer.scheduleMarkRepaint(n);
    }
    const touched = textSel.pages();
    if (pages.some((n) => touched.has(n))) textSel.clear();
  }

  _viewer.destroyControls();

  if (_viewer.opt.outlineLines || _viewer.opt.outlinePars) _viewer.displayPage(_viewer.state.cp.n);
}

/**
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {'left'|'right'} side
 * @param {number} amount
 */
export function modifySelectedWordBbox(viewer, side, amount) {
  const _viewer = viewer || getDefault();
  const selectedWords = _viewer.CanvasSelection.getUiWords();
  if (selectedWords.length !== 1) return;
  const selectedWord = selectedWords[0];
  if (!_viewer._checkWordsCurrent(selectedWords)) return;

  _viewer.doc.editWords([selectedWord.word.line.page], 'Resized word', () => {
    selectedWord.word.bbox[side] += amount;
  });
  if (side === 'left') selectedWord.x(selectedWord.x() + amount);
  UiText.updateWordCanvas(selectedWord);
}

/**
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Object} style
 * @param {string} [style.font]
 * @param {number} [style.size]
 * @param {boolean} [style.bold]
 * @param {boolean} [style.italic]
 * @param {boolean} [style.underline]
 * @param {boolean} [style.smallCaps]
 * @param {boolean} [style.sup]
 */
export async function modifySelectedWordStyle(viewer, style) {
  const _viewer = viewer || getDefault();
  const selectedObjects = _viewer.CanvasSelection.getUiWords();
  if (!selectedObjects || selectedObjects.length === 0) return;

  if (UiText.inputRemove) UiText.inputRemove();
  if (!_viewer._checkWordsCurrent(selectedObjects)) return;

  const pages = [...new Set(selectedObjects.map((wordI) => wordI.word.line.page))];
  _viewer.doc.editWords(pages, 'Changed word style', () => {
    for (const wordI of selectedObjects) {
      if (style.font !== undefined) wordI.word.style.font = style.font;
      if (style.size !== undefined) wordI.word.style.size = style.size;
      if (style.bold !== undefined) wordI.word.style.bold = style.bold;
      if (style.italic !== undefined) wordI.word.style.italic = style.italic;
      if (style.underline !== undefined) wordI.word.style.underline = style.underline;
      if (style.smallCaps !== undefined) wordI.word.style.smallCaps = style.smallCaps;
      if (style.sup !== undefined) wordI.word.style.sup = style.sup;
      // Runs are deltas from the word style rewritten above, so keeping them would change what they mean.
      wordI.word.styleRuns = undefined;
    }
  });

  const selectedN = selectedObjects.length;
  for (let i = 0; i < selectedN; i++) {
    const wordI = selectedObjects[i];

    const fontI = _viewer.doc.fonts.getFont(wordI.word.style, wordI.word.lang);

    wordI.fontFaceName = fontI.fontFaceName;
    wordI.fontFaceStyle = fontI.fontFaceStyle;
    wordI.fontFaceWeight = fontI.fontFaceWeight;
    wordI.smallCapsMult = fontI.smallCapsMult;

    wordI.fontFamilyLookup = fontI.family;

    await UiText.updateWordCanvas(wordI);
  }

  UiOcrWord.updateUI();
}
