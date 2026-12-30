import scribe from '../../scribe.js';
import { shortcutLabel } from './platform.js';
import { getDefault } from './viewerRegistry.js';
import {
  addLayoutBox,
  addLayoutDataTable,
  checkDataColumnsAdjacent, checkDataTablesAdjacent, UiDataColumn, UiLayout, mergeDataColumns, mergeDataTables, splitDataColumn, splitDataTable,
  splitTableRow, mergeTableRows, setTableHeaderRows, UiDataRowSep,
  renderLayoutDataTable, setActiveTable, copyTablePreviewSelection, getTablePreviewMergeColumns, mergeTablePreviewColumns,
  linkTables, unlinkTable, resolveLinkCandidate, resolveUnlinkCandidate,
} from './viewerLayout.js';
import { UiText, UiOcrWord } from './viewerWordObjects.js';
import { nativeTextForPage } from '../../js/textEdits.js';
import { pickReading } from './viewerReadings.js';
import { deleteSelectedWord } from './viewerModifySelectedWords.js';
import { deleteSelectedLayoutDataTable, deleteSelectedLayoutRegion } from './viewerModifySelectedLayout.js';
import {
  applyHighlight, createInkEdges, modifyHighlightComment, removeHighlightGroup, updateHighlightGroupOutline,
} from './viewerHighlights.js';
import { createNote } from './viewerNotes.js';
import { redactWords, removeRedactionGroup, hitTestRedaction } from './viewerRedactions.js';
import { MENU_PLATE_CSS, MENU_ROW_CSS, MENU_SEP_CSS } from './controls/menuStyles.js';
import { fillItemFromTarget, selectFillItem, deleteSelectedFillItem } from './viewerFillSign.js';

/**
 * Resolve a DOM event's target to its UI object.
 * For word targets, returns the word at the pointer coordinates, falling back to the target's word if none is found.
 * @param {MouseEvent} event
 * @returns {?any}
 */
function eventTargetObj(event) {
  const el = /** @type {any} */ (event.target)?.closest?.('.scribe-word, [data-scribe-kind]');
  const obj = el ? el._scribeObj || null : null;
  return obj instanceof UiOcrWord ? obj.viewer.wordAt(event.clientX, event.clientY) ?? obj : obj;
}

/**
 * Whether two content-space axis-aligned boxes overlap.
 * @param {{x: number, y: number, width: number, height: number}} a
 * @param {{x: number, y: number, width: number, height: number}} b
 */
function rectsOverlap(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/**
 * The drag-select marquee as a content-space box, derived from the viewer's current selection bbox.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
function marqueeBox(viewer) {
  return {
    x: Math.min(viewer.bbox.left, viewer.bbox.right),
    y: Math.min(viewer.bbox.top, viewer.bbox.bottom),
    width: Math.abs(viewer.bbox.right - viewer.bbox.left),
    height: Math.abs(viewer.bbox.bottom - viewer.bbox.top),
  };
}

/**
 * Recognize area selected by user in Tesseract.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n - Page number.
 * @param {Object} box
 * @param {number} box.width
 * @param {number} box.height
 * @param {number} box.left
 * @param {number} box.top
 * @param {boolean} [wordMode=false] - Assume selection is single word.
 */
async function recognizeArea(viewer, n, box, wordMode = false) {
  if (box.width < 4 || box.height < 4) return;

  const { doc } = viewer;
  if (!doc.pageStore.hasPage(n, 'active')) {
    console.error('Base text layer must exist prior to recognizing area.');
    return;
  }
  const metrics = doc.pageMetrics[n];
  const { activeLayer } = doc;

  const legacy = true;
  const lstm = true;

  const psm = wordMode ? '8' : '6';

  const upscale = doc.inputData.imageMode && scribe.ScribeDoc.defaults.enableUpscale;

  const raster = await viewer.imageCache.recognitionRaster(n);
  if (!doc.pageMetrics.includes(metrics)) return;
  const res = await doc.recognizePageImp(n, legacy, lstm, true, {
    rectangle: box, tessedit_pageseg_mode: psm, upscale, raster,
  });

  const pageNew = res.convert.page.pageObj;
  if (!doc.pageMetrics.includes(metrics) || !pageNew.lines.some((line) => line.words.length > 0)) return;
  if (doc.pageMetrics[n] !== metrics || doc.activeLayer !== activeLayer || !doc.pageStore.hasPage(n, 'active')) {
    doc.warningHandler({ message: `Page ${n + 1}: the page was moved or its text was switched while an area was being recognized, so the recognized words were not added.` });
    return;
  }

  doc.editWords([n], wordMode ? 'Recognized word' : 'Recognized area', () => {
    scribe.combineOCRPage(pageNew, doc.getPage(n), metrics);
  });

  if (viewer.doc === doc && viewer.textGroupsRenderIndices.includes(n)) viewer.displayPage(viewer.state.cp.n);
}

/**
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n - Page number.
 * @param {Object} box
 * @param {number} box.width
 * @param {number} box.height
 * @param {number} box.left
 * @param {number} box.top
 */
async function addWordManual(viewer, n, box) {
  const wordText = 'A';
  let angleAdjXRect = 0;
  let angleAdjYRect = 0;
  let sinAngle = 0;
  let shiftX = 0;
  let shiftY = 0;
  if (Math.abs(viewer.doc.pageMetrics[n].angle ?? 0) > 0.05) {
    const rotateAngle = viewer.doc.pageMetrics[n].angle || 0;

    const pageDims = viewer.doc.pageMetrics[n].dims;

    sinAngle = Math.sin(rotateAngle * (Math.PI / 180));
    const cosAngle = Math.cos(rotateAngle * (Math.PI / 180));

    shiftX = sinAngle * (pageDims.height * 0.5) * -1 || 0;
    shiftY = sinAngle * ((pageDims.width - shiftX) * 0.5) || 0;

    const baselineY = (box.top + box.height) - (box.height) / 3;

    const angleAdjYInt = (1 - cosAngle) * (baselineY - shiftY) - sinAngle * (box.left - shiftX);
    const angleAdjXInt = sinAngle * ((baselineY - shiftY) - angleAdjYInt * 0.5);

    angleAdjXRect = angleAdjXInt + shiftX;
    angleAdjYRect = angleAdjYInt + shiftY;
  }

  const rectTopHOCR = box.top - angleAdjYRect;
  const rectBottomHOCR = box.top + box.height - angleAdjYRect;

  const rectLeftHOCR = box.left - angleAdjXRect;
  const rectRightHOCR = box.left + box.width - angleAdjXRect;

  const wordBox = {
    left: rectLeftHOCR, top: rectTopHOCR, right: rectRightHOCR, bottom: rectBottomHOCR,
  };

  const pageObj = new scribe.utils.ocr.OcrPage(n, viewer.doc.pageStore.readOnlyPage(n).dims);
  const lineObjTemp = new scribe.utils.ocr.OcrLine(pageObj, wordBox, [0, 0], 10, null);
  pageObj.lines = [lineObjTemp];
  const wordIDNew = scribe.utils.getRandomAlphanum(10);
  const wordObj = new scribe.utils.ocr.OcrWord(lineObjTemp, wordIDNew, wordText, wordBox);
  wordObj.conf = 100;
  lineObjTemp.words = [wordObj];

  viewer.doc.editWords([n], 'Added word', () => {
    scribe.combineOCRPage(pageObj, viewer.doc.getPage(n), viewer.doc.pageMetrics[n], true, false);
  });

  const wordObjNew = scribe.utils.ocr.getPageWord(viewer.doc.pageStore.readOnlyPage(n), wordIDNew);

  if (!wordObjNew) throw new Error('Failed to add word to page.');

  const angle = viewer.doc.pageMetrics[n].angle || 0;
  const imageRotated = Math.abs(angle ?? 0) > 0.05;

  const angleAdjLine = imageRotated ? scribe.utils.ocr.calcLineStartAngleAdj(wordObjNew.line) : { x: 0, y: 0 };
  const angleAdjWord = imageRotated ? scribe.utils.ocr.calcWordAngleAdj(wordObj) : { x: 0, y: 0 };

  const linebox = wordObjNew.line.bbox;
  const baseline = wordObjNew.line.baseline;

  const visualBaseline = linebox.bottom + baseline[1] + angleAdjLine.y + angleAdjWord.y;

  const outlineWord = viewer.opt.outlineWords || viewer.state.displayMode === 'eval' && wordObj.conf > scribe.ScribeDoc.defaults.confThreshHigh && !wordObj.matchTruth;

  const wordCanvas = new UiOcrWord({
    visualLeft: box.left,
    yActual: visualBaseline,
    topBaseline: visualBaseline,
    rotation: 0,
    word: wordObj,
    outline: outlineWord,
    fillBox: false,
    listening: !viewer.useCustomSelection,
    viewer,
  });

  const group = viewer.getTextGroup(n);
  const lineDiv = document.createElement('div');
  lineDiv.className = 'scribe-line';
  group.appendChild(lineDiv);
  lineDiv.appendChild(wordCanvas.el);
  if (!viewer._wordObjs[n]) viewer._wordObjs[n] = [];
  viewer._wordObjs[n].push(wordCanvas);
  viewer._wordObjMaps[n]?.set(wordObj.id, wordCanvas);
  if (viewer.textSel) {
    viewer.textSel.invalidatePage(n);
    if (viewer.textSel.pages().has(n)) viewer.textSel.clear();
  }
}

const menuIcon = (inner) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true">${inner}</svg>`;

export const CM_COPY_SVG = menuIcon('<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.5"/>');
export const CM_EDIT_SVG = menuIcon('<path d="M4 20.5h7"/><path d="M14.5 4.5l5 5L9.5 19.5l-6 1 1-6z"/>');
// Stem and both bowls share the 4.5 to 19.5 span, the lower bowl the larger, the letter centered on the 24-grid.
export const CM_BOLD_SVG = menuIcon('<path d="M7.5 4.5v15"/><path d="M7.5 4.5h5.2a3.6 3.6 0 0 1 0 7.2H7.5"/><path d="M7.5 11.7h5.6a3.9 3.9 0 0 1 0 7.8H7.5"/>');
export const CM_ITALIC_SVG = menuIcon('<path d="M10.5 4.5h7"/><path d="M6.5 19.5h7"/><path d="M14 4.5l-4 15"/>');
const CM_UNDERLINE_SVG = menuIcon('<path d="M7 4.6v6.4a5 5 0 0 0 10 0V4.6"/><path d="M6 19.4h12"/>');
const CM_STRIKE_SVG = menuIcon('<path d="M4 12h16"/><path d="M16.4 8.1A4.2 3.1 0 0 0 12 5.6c-2.4 0-4.2 1.2-4.2 2.9M7.6 15.9A4.2 3.1 0 0 0 12 18.4c2.4 0 4.2-1.2 4.2-2.9"/>');
const CM_COMMENT_SVG = menuIcon('<path d="M20 14.4a2 2 0 0 1-2 2H9.2L5 19.6V6.6a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2Z"/><path d="M12 8.1v4.2M9.9 10.2h4.2"/>');
const CM_REDACT_SVG = menuIcon('<path d="M4 6.6h16"/><path d="M4 17.4h9"/><rect x="4" y="10.3" width="16" height="3.4" rx="0.5" fill="currentColor" stroke="none"/>');
const CM_BOOKMARK_SVG = menuIcon('<path d="M7 4h10v16l-5-3.6L7 20V4Z"/>');
const CM_IDENTIFY_SVG = menuIcon('<circle cx="12" cy="12" r="5.2"/><path d="M12 3.5V7M12 17v3.5M3.5 12H7M17 12h3.5"/>');
export const CM_TRASH_SVG = menuIcon('<path d="M5.5 7h13"/><path d="M10 7V5h4v2"/><path d="M7.5 7l.6 12.3a1 1 0 0 0 1 .7h5.8a1 1 0 0 0 1-.7L16.5 7"/>');
const CM_PICK_SVG = menuIcon('<path d="M5 12.5l4.5 4.5L19 7"/>');
const CM_SPLIT_SVG = menuIcon('<path d="M12 4.5v3.4M12 10.3v3.4M12 16.1v3.4"/><path d="M8.6 12H4M6.1 9.9 4 12l2.1 2.1"/><path d="M15.4 12H20M17.9 9.9 20 12l-2.1 2.1"/>');
const CM_MERGE_SVG = menuIcon('<path d="M12 5v14"/><path d="M4 12h4.6M6.5 9.9 8.6 12l-2.1 2.1"/><path d="M20 12h-4.6M17.5 9.9 15.4 12l2.1 2.1"/>');
const CM_SPLIT_ROW_SVG = menuIcon('<path d="M4.5 12h3.4M10.3 12h3.4M16.1 12h3.4"/><path d="M12 8.6V4M9.9 6.1 12 4l2.1 2.1"/><path d="M12 15.4V20M9.9 17.9 12 20l2.1-2.1"/>');
const CM_MERGE_ROW_SVG = menuIcon('<path d="M5 12h14"/><path d="M12 4v4.6M9.9 6.5 12 8.6l2.1-2.1"/><path d="M12 20v-4.6M9.9 17.5 12 15.4l2.1 2.1"/>');
const CM_HEADER_ROW_SVG = menuIcon('<rect x="4" y="5" width="16" height="14" rx="1.5"/><path d="M4 10h16" stroke-width="2.6"/><path d="M4 14.5h16"/>');
const CM_LINK_SVG = menuIcon('<path d="M10 14a4.2 4.2 0 0 0 6 0l3-3a4.24 4.24 0 0 0-6-6l-1.7 1.7"/><path d="M14 10a4.2 4.2 0 0 0-6 0l-3 3a4.24 4.24 0 0 0 6 6l1.7-1.7"/>');
const CM_UNLINK_SVG = menuIcon('<path d="M10 14a4.2 4.2 0 0 0 6 0l3-3a4.24 4.24 0 0 0-6-6l-1.7 1.7"/>'
  + '<path d="M14 10a4.2 4.2 0 0 0-6 0l-3 3a4.24 4.24 0 0 0 6 6l1.7-1.7"/><path d="M4 4l16 16" stroke-width="1.9"/>');
const CM_TABLE_SVG = menuIcon('<rect x="4" y="5" width="16" height="14" rx="1.5"/><path d="M4 10h16M10.5 10v9M15.3 10v9"/>');
const CM_ROTATE_L_SVG = menuIcon('<path d="M5.5 8.25A7.5 7.5 0 1 0 12 4.5"/><path d="M8.5 4.5 12 2.8 12 6.2Z" fill="currentColor" stroke="none"/>');
const CM_ROTATE_R_SVG = menuIcon('<path d="M18.5 8.25A7.5 7.5 0 1 1 12 4.5"/><path d="M15.5 4.5 12 2.8 12 6.2Z" fill="currentColor" stroke="none"/>');
// Color swatch for the touch callout's Highlight button.
const CM_SWATCH_HTML = '<span class="scribe-cm-swatch"></span>';
const CM_HIGHLIGHT_SVG = '<svg viewBox="0 0 20 20" fill="currentColor" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true">'
  + '<path class="scribe-hl-tip" d="M6 13V4.5A2 2 0 0 1 8.9 2.7L13 4.8a2 2 0 0 1 1 1.7V13Z"/>'
  + '<path d="M3 18l.6-1.8A1.7 1.7 0 0 1 5.2 15h9.6a1.7 1.7 0 0 1 1.6 1.2L17 18Z"/></svg>';
const CM_AUTOMATE_SVG = menuIcon('<path d="M5 7.2l5.6 4.8L5 16.8z"/><path d="M14 7.5h5.5M14 12h5.5M14 16.5h3.5"/>');

const addLayoutTableClick = () => {
  const viewer = mv();
  hideContextMenu();
  viewer._armAddLayoutTable?.();
};

/* The one treatment for a toggled-on menu row, so a new toggle never invents its own indication. */
const setMenuToggled = (btn, on) => { btn.querySelector('.scribe-cm-slot')?.classList.toggle('scribe-cm-on', !!on); };

const createContextMenuHTML = () => {
  const menuDiv = document.createElement('div');
  menuDiv.id = 'scribe-context-menu';

  /**
   * Build one menu row: a button with a leading icon slot and a label.
   * @param {string} id
   * @param {string} label
   * @param {string} slotHTML - Icon SVG (or swatch) markup for the leading 16px slot.
   * @param {(e: MouseEvent) => void} onClick
   * @param {boolean} [danger] - Style as the destructive row (red icon, red-tinted hover).
   */
  const item = (id, label, slotHTML, onClick, danger = false) => {
    const btn = document.createElement('button');
    btn.id = id;
    if (danger) btn.className = 'scribe-cm-danger';
    btn.style.display = 'none';
    const inner = document.createElement('span');
    // Flex layout lives on this inner span, not the button: rows are shown by setting the button's inline `display` to `initial`, which would clobber a stylesheet `display: flex` on the button.
    inner.className = 'scribe-cm-inner';
    const slot = document.createElement('span');
    slot.className = 'scribe-cm-slot';
    slot.innerHTML = slotHTML;
    const lbl = document.createElement('span');
    lbl.className = 'scribe-cm-lbl';
    lbl.textContent = label;
    inner.append(slot, lbl);
    btn.appendChild(inner);
    btn.addEventListener('click', onClick);
    return btn;
  };

  // The two style rows carry a trailing shortcut hint, which no other row needs.
  const withHint = (btn, hint) => {
    const h = document.createElement('span');
    h.className = 'scribe-cm-hint';
    h.textContent = hint;
    btn.querySelector('.scribe-cm-inner')?.appendChild(h);
    return btn;
  };

  // The trailing glyph marks a row that opens the Automate panel rather than acting on the selection itself.
  const withAutomateGlyph = (btn) => {
    const g = document.createElement('span');
    g.className = 'scribe-cm-autoglyph';
    g.innerHTML = CM_AUTOMATE_SVG;
    btn.querySelector('.scribe-cm-inner')?.appendChild(g);
    return btn;
  };

  // Per-open visibility only shows or hides these rows, never reorders them, so the order here is what the user sees.
  const groups = [
    [
      item('contextMenuEditLineButton', 'Edit Line', CM_EDIT_SVG, editLineClick),
      item('contextMenuCopyLineTextButton', 'Copy Line Text', CM_COPY_SVG, copyLineTextClick),
      item('contextMenuCopyButton', 'Copy', CM_COPY_SVG, copySelectionClick),
      item('contextMenuCopyCellsButton', 'Copy', CM_COPY_SVG, copyCellsClick),
      item('contextMenuCopyHighlightButton', 'Copy Highlighted Text', CM_COPY_SVG, copyHighlightClick),
      item('contextMenuCopyLayoutTableContentsButton', 'Copy Table Contents', CM_COPY_SVG, copyTableContentsClick),
    ],
    [
      withHint(item('contextMenuBoldButton', 'Bold', CM_BOLD_SVG, boldToggleClick), shortcutLabel('B')),
      withHint(item('contextMenuItalicButton', 'Italic', CM_ITALIC_SVG, italicToggleClick), shortcutLabel('I')),
    ],
    [
      item('contextMenuHighlightButton', 'Highlight', CM_HIGHLIGHT_SVG, highlightSelectionClick),
      item('contextMenuCommentButton', 'Comment', CM_COMMENT_SVG, commentSelectionClick),
      item('contextMenuUnderlineButton', 'Underline', CM_UNDERLINE_SVG, underlineSelectionClick),
      item('contextMenuStrikethroughButton', 'Strikethrough', CM_STRIKE_SVG, strikeoutSelectionClick),
      item('contextMenuBookmarkButton', 'Add bookmark', CM_BOOKMARK_SVG, addBookmarkClick),
      item('contextMenuRotatePageLeftButton', 'Rotate page left', CM_ROTATE_L_SVG, rotatePageLeftClick),
      item('contextMenuRotatePageRightButton', 'Rotate page right', CM_ROTATE_R_SVG, rotatePageRightClick),
    ],
    [
      item('contextMenuIdentifyFontButton', 'Identify font', CM_IDENTIFY_SVG, identifyFontClick),
    ],
    // One row per other reading of the right-clicked word, labeled when the menu opens.
    Array.from({ length: 9 }, (_, i) => item(`contextMenuReadingButton${i}`, '', CM_PICK_SVG, () => readingClick(i))),
    [
      item('contextMenuSplitWordButton', 'Split Word', CM_SPLIT_SVG, splitWordClick),
      item('contextMenuMergeWordsButton', 'Merge Words', CM_MERGE_SVG, mergeWordsClick),
      item('contextMenuDeleteWordsButton', 'Delete Words', CM_TRASH_SVG, deleteWordsClick),
    ],
    [
      item('contextMenuAddLayoutTableButton', 'Add Table', CM_TABLE_SVG, addLayoutTableClick),
      item('contextMenuSplitColumnButton', 'Split Column', CM_SPLIT_SVG, splitDataColumnClick),
      item('contextMenuSplitRowButton', 'Split Row', CM_SPLIT_ROW_SVG, splitRowClick),
      item('contextMenuMergeRowsButton', 'Merge Rows', CM_MERGE_ROW_SVG, mergeRowsClick),
      item('contextMenuMergeRowAboveButton', 'Merge with Row Above', CM_MERGE_ROW_SVG, mergeRowAboveClick),
      item('contextMenuMergeRowBelowButton', 'Merge with Row Below', CM_MERGE_ROW_SVG, mergeRowBelowClick),
      item('contextMenuHeaderRowButton', 'Header row', CM_HEADER_ROW_SVG, headerRowClick),
      item('contextMenuCaptureLinesButton', 'Capture whole lines', CM_TABLE_SVG, captureLinesClick),
      item('contextMenuMergeColumnsButton', 'Merge Columns', CM_MERGE_SVG, mergeDataColumnsClick),
      item('contextMenuMergeTablesButton', 'Merge Tables', CM_MERGE_SVG, mergeDataTablesClick),
      item('contextMenuLinkTablesButton', 'Link Tables', CM_LINK_SVG, linkTablesClick),
      item('contextMenuUnlinkTablesButton', 'Unlink at Page Break', CM_UNLINK_SVG, unlinkTablesClick),
      item('contextMenuSplitTableButton', 'New Table from Columns', CM_TABLE_SVG, splitDataTableClick),
      item('contextMenuDeleteLayoutTableButton', 'Delete Table', CM_TRASH_SVG, deleteLayoutDataTableClick),
      item('contextMenuDeleteLayoutRegionButton', 'Delete', CM_TRASH_SVG, deleteLayoutRegionClick),
    ],
    [
      item('contextMenuDeleteHighlightButton', 'Delete Highlight', CM_TRASH_SVG, deleteHighlightClick),
      item('contextMenuDeleteRedactionButton', 'Delete Redaction', CM_TRASH_SVG, deleteRedactionClick),
      item('contextMenuDeleteFillItemButton', 'Delete', CM_TRASH_SVG, deleteFillItemClick),
    ],
    [
      item('contextMenuDeleteTextLinesButton', 'Delete Lines', CM_TRASH_SVG, deleteTextLinesClick, true),
      item('contextMenuDeleteImageButton', 'Delete Image', CM_TRASH_SVG, deleteGraphicsClick, true),
      item('contextMenuRedactButton', 'Redact', CM_REDACT_SVG, redactSelectionClick),
    ],
    // The automation hand-offs stay last, and the group stays short.
    [
      withAutomateGlyph(item('contextMenuRedactEverywhereButton', 'Redact everywhere…', CM_REDACT_SVG, redactEverywhereClick)),
    ],
  ];

  groups.forEach((buttons, i) => {
    if (i > 0) {
      const sep = document.createElement('div');
      sep.className = 'scribe-cm-sep';
      sep.style.display = 'none';
      menuDiv.appendChild(sep);
    }
    const group = document.createElement('div');
    group.className = 'scribe-cm-group';
    for (const btn of buttons) group.appendChild(btn);
    menuDiv.appendChild(group);
  });

  return menuDiv;
};

// The context menu is a singleton DOM element shared across viewers (only one can be visible at a
// time). When opened we store the owning viewer on `_menuViewer` and click handlers act on it.
/** @type {?import('../viewer.js').ScribeViewer} */
let _menuViewer = null;
function mv() { return _menuViewer || getDefault(); }

/** @param {number} i */
const readingClick = (i) => {
  const viewer = mv();
  hideContextMenu();
  const uiWord = viewer.contextMenuWord;
  if (uiWord) pickReading(viewer, uiWord, i);
};

const splitWordClick = () => {
  const viewer = mv();
  hideContextMenu();
  const uiWord = viewer.contextMenuWord;

  if (!uiWord || !viewer._checkWordsCurrent([uiWord])) return;

  const splitIndex = UiOcrWord.getCursorIndex(uiWord);
  const { wordA, wordB } = scribe.utils.splitOcrWord(uiWord.word, splitIndex, viewer.doc.fonts);

  viewer.doc.editWords([uiWord.word.line.page], 'Split word', () => {
    scribe.utils.ocr.replaceLineWords(uiWord.word.line, [uiWord.word], [wordA, wordB]);
  });

  viewer.displayPage(viewer.state.cp.n);
};

const mergeWordsClick = () => {
  const viewer = mv();
  hideContextMenu();

  const selectedUiWords = viewer.CanvasSelection.getUiWords();
  const selectedWords = selectedUiWords.map((x) => x.word);
  if (selectedUiWords.length < 2 || !scribe.utils.checkOcrWordsAdjacent(selectedWords)) return;
  if (!viewer._checkWordsCurrent(selectedUiWords)) return;
  viewer.doc.editWords([selectedWords[0].line.page], 'Merged words', () => {
    scribe.utils.ocr.replaceLineWords(selectedWords[0].line, selectedWords, [scribe.utils.mergeOcrWords(selectedWords)]);
  });

  viewer.displayPage(viewer.state.cp.n);
};

const deleteLayoutDataTableClick = () => {
  const viewer = mv();
  hideContextMenu();
  deleteSelectedLayoutDataTable(viewer);
};

const deleteLayoutRegionClick = () => {
  const viewer = mv();
  hideContextMenu();
  deleteSelectedLayoutRegion(viewer);
};

const copyTableContentsClick = () => {
  const viewer = mv();
  hideContextMenu();
  const selectedColumns = viewer.CanvasSelection.getUiDataColumns();
  if (selectedColumns.length === 0 || !navigator.clipboard) return;

  const table = document.createElement('table');

  if (!selectedColumns[0].uiTable.tableContent) return;

  selectedColumns[0].uiTable.tableContent.rowWordArr.forEach((row) => {
    const tr = document.createElement('tr');
    row.forEach((cell) => {
      const td = document.createElement('td');
      td.textContent = cell.map((word) => word.text).join(' ');
      tr.appendChild(td);
    });
    table.appendChild(tr);
  });

  navigator.clipboard.write([
    new ClipboardItem({
      'text/html': new Blob([table.outerHTML], { type: 'text/html' }),
      'text/plain': new Blob([table.innerText], { type: 'text/plain' }),
    }),
  ]);
};

const mergeDataColumnsClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer.state.tablePreview) {
    mergeTablePreviewColumns(viewer);
    return;
  }
  mergeDataColumns(viewer.CanvasSelection.getUiDataColumns());
  viewer.destroyControls();
};

const mergeDataTablesClick = () => {
  const viewer = mv();
  hideContextMenu();
  const dataTableArr = viewer.CanvasSelection.getDataTables();
  mergeDataTables(dataTableArr);
  viewer.destroyControls();
};

/** @type {?LayoutDataTable} */ let linkTargetTable = null;
/** @type {?LayoutDataTable} */ let unlinkTargetTable = null;

const linkTablesClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (linkTargetTable) linkTables(viewer, linkTargetTable);
  linkTargetTable = null;
  viewer.destroyControls();
};

const unlinkTablesClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (unlinkTargetTable) unlinkTable(viewer, unlinkTargetTable);
  unlinkTargetTable = null;
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

/**
 * Target table, cell range, and click coordinates captured when opening the table context menu.
 * @type {?{uiTable: import('./viewerLayoutTable.js').UiDataTable, r: number, r2: number, c: number, x: ?number, y: ?number, gapX?: number}}
 */
let tableMenuTarget = null;

const splitDataColumnClick = () => {
  const viewer = mv();
  hideContextMenu();
  const t = tableMenuTarget;
  tableMenuTarget = null;
  const column = t ? t.uiTable.columns[t.c] : viewer.CanvasSelection.getUiDataColumns()[0];
  if (!column) return;
  const n = column.layoutBox.table.page.n;
  let x = t?.gapX ?? t?.x ?? viewer.pageToLocal(n, 0, viewer.contextMenuPointer.x - viewer._pageLeft(n), viewer.contextMenuPointer.y - viewer.getPageStop(n)).x;
  if (t && t.gapX == null && t.x != null && t.uiTable.tableContent) {
    const words = (t.uiTable.tableContent.rowWordArr[t.r]?.[t.c] || []).slice().sort((a, b) => a.bbox.left - b.bbox.left);
    const lineH = words.length ? words.reduce((sum, w) => sum + (w.bbox.bottom - w.bbox.top), 0) / words.length : 0;
    let best = null;
    for (let i = 1; i < words.length; i++) {
      if (words[i].bbox.left <= words[i - 1].bbox.right) continue;
      const mid = (words[i - 1].bbox.right + words[i].bbox.left) / 2;
      if (best == null || Math.abs(mid - x) < Math.abs(best - x)) best = mid;
    }
    if (best != null && Math.abs(best - x) <= lineH / 2) x = best;
  }
  splitDataColumn(column, x);
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

const splitRowClick = () => {
  const viewer = mv();
  hideContextMenu();
  const t = tableMenuTarget;
  tableMenuTarget = null;
  if (!t || !t.uiTable.tableContent) return;
  const gaps = scribe.utils.tableRowTextGaps(t.uiTable.tableContent.rowWordArr[t.r].flat());
  if (gaps.length === 0) return;
  let gap = gaps[0];
  if (t.y != null) for (const g of gaps) if (Math.abs(g.y - t.y) < Math.abs(gap.y - t.y)) gap = g;
  splitTableRow(viewer, t.uiTable, t.r, gap.y);
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

const mergeRowsClick = () => {
  const viewer = mv();
  hideContextMenu();
  const t = tableMenuTarget;
  tableMenuTarget = null;
  if (!t) return;
  mergeTableRows(viewer, t.uiTable, Math.min(t.r, t.r2), Math.max(t.r, t.r2));
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

const mergeRowAboveClick = () => {
  const viewer = mv();
  hideContextMenu();
  const t = tableMenuTarget;
  tableMenuTarget = null;
  if (!t) return;
  mergeTableRows(viewer, t.uiTable, t.r - 1, t.r);
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

const mergeRowBelowClick = () => {
  const viewer = mv();
  hideContextMenu();
  const t = tableMenuTarget;
  tableMenuTarget = null;
  if (!t) return;
  mergeTableRows(viewer, t.uiTable, t.r, t.r + 1);
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

const headerRowClick = () => {
  const viewer = mv();
  hideContextMenu();
  const t = tableMenuTarget;
  tableMenuTarget = null;
  if (!t) return;
  const table = t.uiTable.layoutDataTable;
  const lo = Math.min(t.r, t.r2);
  const hi = Math.max(t.r, t.r2);
  // `headerRows` is a prefix count, so toggling on includes rows through `hi` and toggling off truncates at `lo`.
  setTableHeaderRows(viewer, table, hi < (table.headerRows ?? 1) ? lo : hi + 1);
  if (!viewer.state.tablePreview) viewer.destroyControls();
};

const splitDataTableClick = () => {
  const viewer = mv();
  hideContextMenu();
  splitDataTable(viewer.CanvasSelection.getUiDataColumns());
  viewer.destroyControls();
};

const copyCellsClick = () => {
  const viewer = mv();
  hideContextMenu();
  copyTablePreviewSelection(viewer);
};

/* Line capture pairs with the `left` inclusion rule, because indented row labels overhang the column and a majority test would miss exactly the lines this feature exists to catch. */
const captureLinesClick = () => {
  const viewer = mv();
  hideContextMenu();
  const cols = viewer.CanvasSelection.getUiDataColumnsCopy();
  if (cols.length === 0) return;
  const table = cols[0].layoutBox.table;
  const n = table.page.n;
  const target = cols.every((c) => c.layoutBox.inclusionLevel === 'line') ? 'word' : 'line';
  const ids = cols.map((c) => c.layoutBox.id);
  const snap = viewer.doc.docHistory.snapshotLayout(viewer.doc, [n]);
  cols.forEach((c) => {
    c.layoutBox.inclusionLevel = target;
    c.layoutBox.inclusionRule = target === 'line' ? 'left' : 'majority';
  });
  viewer.doc.docHistory.recordLayout(snap, target === 'line' ? 'Set column to capture whole lines' : 'Set column to capture words');
  renderLayoutDataTable(viewer, table);
  viewer.CanvasSelection.selectLayoutBoxesById(ids);
  viewer.layoutTablesEdited(n);
};

/**
 * Which markup slot of `viewer.contextMenuWord` the menu's Delete/Copy verbs act on: its highlight fill or its line markup.
 * @type {('highlight'|'line')}
 */
let contextMenuMarkupSlot = 'highlight';

const deleteHighlightClick = () => {
  const viewer = mv();
  hideContextMenu();
  // The delete item is only offered on a marked word, so the guard inside `removeHighlightGroup` normally does not fire.
  removeHighlightGroup(viewer, viewer.contextMenuWord, contextMenuMarkupSlot);
};

/** Mark the words under the current text selection for redaction (destructive at export). */
const redactSelectionClick = () => {
  const viewer = mv();
  hideContextMenu();
  const words = viewer.getWordsUnderTextSelection();
  if (words.length === 0) return;
  const { added } = redactWords(viewer, words.map((kw) => kw.word));
  viewer.clearTextSelection();
  if (added > 0 && viewer._onRedactMark) viewer._onRedactMark(added);
};

/**
 * Open the Automate panel with Redact terms staged from the selection captured at menu open.
 * Nothing runs from here, so Run stays a deliberate click.
 */
const redactEverywhereClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (!viewer._automatePanel?.automations || !redactEverywhereTerm) return;
  viewer._automatePanel.launchAutomation('redact-terms', { terms: [redactEverywhereTerm] });
  viewer.clearTextSelection();
};

/** Delete the redaction mark group under the right-click point (resolved at menu open). */
const deleteRedactionClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (redactTarget) removeRedactionGroup(viewer, redactTarget.groupId);
  redactTarget = null;
};

const deleteFillItemClick = () => {
  const viewer = mv();
  hideContextMenu();
  deleteSelectedFillItem(viewer);
};

const deleteTextLinesClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._editTextDeleteSelection) viewer._editTextDeleteSelection();
};

const deleteGraphicsClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._graphicsEditDeleteSelection) viewer._graphicsEditDeleteSelection();
};

/** @param {{count: number, images: number, paths: number}} counts */
export const graphicsDeleteLabel = (counts) => {
  if (counts.count === 1) return counts.paths === 1 ? 'Delete Shape' : 'Delete Image';
  if (counts.paths === 0) return `Delete ${counts.count} Images`;
  if (counts.images === 0) return `Delete ${counts.count} Shapes`;
  return `Delete ${counts.count} Objects`;
};

const editLineClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._editTextEditLine) viewer._editTextEditLine();
};

/** Copy the box-selected lines' text (Edit Text mode). */
const copyLineTextClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._editTextCopySelection) viewer._editTextCopySelection();
};

/** Toggle bold on the box-selected lines' words (Edit Text mode). */
const boldToggleClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._editTextToggleStyle) viewer._editTextToggleStyle('bold');
};

/** Toggle italic on the box-selected lines' words (Edit Text mode). */
const italicToggleClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._editTextToggleStyle) viewer._editTextToggleStyle('italic');
};

/** Copy the current text selection. */
const copySelectionClick = () => {
  const viewer = mv();
  if (viewer.useCustomSelection) {
    const text = viewer.textSel.getText();
    if (text) navigator.clipboard?.writeText(text).catch(() => {});
  } else {
    // Native selection exposes no text handle, so execCommand('copy') fires a trusted copy event that the document listener fills with proper OCR text.
    // Not a synthetic ClipboardEvent: Firefox nulls its clipboardData, so the listener would have nothing to write.
    try { document.execCommand('copy'); } catch { /* clipboard unavailable, so nothing to copy */ }
  }
  hideContextMenu();
};

/** Copy the right-clicked markup's text: its group's words in reading order, one clipboard line per OCR line. */
const copyHighlightClick = () => {
  const viewer = mv();
  hideContextMenu();
  const kw = viewer.contextMenuWord;
  const isLine = contextMenuMarkupSlot === 'line';
  if (!kw || (isLine ? !kw.markupType : !kw.highlightColor)) return;
  // Snippet-level fidelity is enough here.
  const words = viewer.getUiWords()
    .filter((w) => (isLine
      ? w.markupType && (kw.markupGroupId ? w.markupGroupId === kw.markupGroupId : w.markupRectElem === kw.markupRectElem)
      : w.highlightColor && (kw.highlightGroupId ? w.highlightGroupId === kw.highlightGroupId : w.highlightRectElem === kw.highlightRectElem)))
    .sort((a, b) => a.word.line.page.n - b.word.line.page.n
      || a.word.line.bbox.top - b.word.line.bbox.top || a.x() - b.x());
  /** @type {Array<Array<string>>} */
  const lines = [];
  let lastLineId = null;
  for (const w of words) {
    if (w.word.line.id !== lastLineId) { lines.push([]); lastLineId = w.word.line.id; }
    lines[lines.length - 1].push(w.word.text);
  }
  const text = lines.map((ws) => ws.join(' ')).join('\n');
  if (!text) return;
  navigator.clipboard?.writeText(text).catch(() => {});
};

/** Highlight the words under the current browser text selection, using the color the toolbar's highlight tool last set (mirrored to viewer._highlightColor). */
const highlightSelectionClick = () => {
  const viewer = mv();
  hideContextMenu();
  const color = viewer._highlightColor;
  const words = viewer.getWordsUnderTextSelection();
  if (!color || words.length === 0) return;
  const fresh = words.filter((w) => !w.highlightColor);
  applyHighlight(viewer, words, color, 0.5);
  viewer.clearTextSelection();
  if (fresh.length > 0 && viewer._armLiveHighlight) viewer._armLiveHighlight(fresh);
};

// Underline and strikethrough have no toolbar color tool like highlight's, so they need these hardcoded defaults.
const UNDERLINE_COLOR_DEFAULT = '#81c784';
const STRIKEOUT_COLOR_DEFAULT = '#e53935';

/** Underline (annotation, not the word text style) the words under the current text selection. */
const underlineSelectionClick = () => {
  const viewer = mv();
  hideContextMenu();
  const words = viewer.getWordsUnderTextSelection();
  if (words.length === 0) return;
  applyHighlight(viewer, words, UNDERLINE_COLOR_DEFAULT, 1, 'underline');
  viewer.clearTextSelection();
};

/** Strike through (annotation) the words under the current text selection. */
const strikeoutSelectionClick = () => {
  const viewer = mv();
  hideContextMenu();
  const words = viewer.getWordsUnderTextSelection();
  if (words.length === 0) return;
  applyHighlight(viewer, words, STRIKEOUT_COLOR_DEFAULT, 1, 'strikeout');
  viewer.clearTextSelection();
};

/**
 * Comment on the highlight under the cursor, highlight the current text selection and comment on that, or (with no such target) drop a freestanding note at the click point.
 * The first two open `viewer._openCommentEditor`.
 * The note path uses `createNote` + `viewer._openNoteEditor`.
 * Both editors are installed on the viewer by the highlight tool.
 * @param {MouseEvent} event
 */
const commentSelectionClick = (event) => {
  const viewer = mv();
  hideContextMenu();
  // `_openCommentEditor` opens a highlight card that closes on any outside click at the document level.
  // Stop propagation so this menu click does not reach that closer and dismiss the card `_openCommentEditor` opens.
  event.stopPropagation();
  if (commentTargetWord && (commentTargetWord.highlightColor || commentTargetWord.markupType) && viewer._openCommentEditor) {
    viewer._openCommentEditor([commentTargetWord]);
    return;
  }
  const color = viewer._highlightColor;
  const words = viewer.getWordsUnderTextSelection();
  if (color && words.length > 0 && viewer._openCommentEditor) {
    applyHighlight(viewer, words, color, 0.5);
    viewer.clearTextSelection();
    viewer._openCommentEditor(words);
    return;
  }
  if (commentNoteTarget && viewer._openNoteEditor) {
    const { n } = commentNoteTarget;
    const at = viewer.pageToLocal(n, 'scanned', commentNoteTarget.x, commentNoteTarget.y);
    const annot = createNote(viewer, n, at.x, at.y);
    viewer.renderNotes(n);
    viewer.annotationsEdited(n);
    // Refresh the Comments panel so the new note is listed, then focus its inline editor last so the rebuild does not steal focus.
    if (viewer.onEditCallback) viewer.onEditCallback();
    viewer._openNoteEditor(annot, n);
  }
};

/** Add a bookmark to the page under the cursor via the host-installed `_addBookmark`. */
const addBookmarkClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (viewer._addBookmark && bookmarkTargetPage >= 0) viewer._addBookmark(bookmarkTargetPage);
};

const rotatePageLeftClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (rotateTargetPage >= 0) viewer.rotatePage(rotateTargetPage, -90);
};

const rotatePageRightClick = () => {
  const viewer = mv();
  hideContextMenu();
  if (rotateTargetPage >= 0) viewer.rotatePage(rotateTargetPage, 90);
};

const deleteWordsClick = () => {
  const viewer = mv();
  hideContextMenu();
  deleteSelectedWord(viewer);
  viewer.destroyControls();
};

// Keep this popup `position: fixed`, never absolute: an absolute menu opened near the window bottom extends the document's scroll overflow and summons a page scrollbar.
/** @type {?HTMLElement} */
let menuNode = null;
/** @type {?HTMLStyleElement} */
let contextMenuStyleElem = null;
/** @type {HTMLButtonElement} */ let contextMenuSplitWordButtonElem;
/** @type {Array<HTMLButtonElement>} */ let contextMenuReadingButtonElems = [];
/** @type {HTMLButtonElement} */ let contextMenuDeleteWordsButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuMergeWordsButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuMergeColumnsButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuSplitColumnButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuSplitRowButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuMergeRowsButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuMergeRowAboveButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuMergeRowBelowButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuHeaderRowButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCaptureLinesButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCopyCellsButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteLayoutRegionButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteLayoutTableButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCopyLayoutTableContentsButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuMergeTablesButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuLinkTablesButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuUnlinkTablesButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuSplitTableButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuAddLayoutTableButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteHighlightButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuRedactButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteRedactionButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteFillItemButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteTextLinesButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuDeleteImageButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuRedactEverywhereButtonElem;

/**
 * The short selection text the Redact-everywhere row would stage as a term.
 * Empty when the selection is too long to read as a term. Reset on every `contextMenuFunc`.
 */
let redactEverywhereTerm = '';

/**
 * The redaction mark under the right-click point, resolved when the menu opens.
 * @type {?{ n: number, groupId: string }}
 */
let redactTarget = null;
/** @type {HTMLButtonElement} */ let contextMenuHighlightButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuUnderlineButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuStrikethroughButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCommentButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuBookmarkButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuIdentifyFontButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCopyButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuRotatePageLeftButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuRotatePageRightButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuEditLineButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuBoldButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuItalicButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCopyLineTextButtonElem;
/** @type {HTMLButtonElement} */ let contextMenuCopyHighlightButtonElem;
/**
 * The highlighted word the context menu's Comment item edits, or null to comment the current text selection instead.
 * Reset on every `contextMenuFunc` so a handler never reads a stale target.
 * @type {?import('./viewerWordObjects.js').UiOcrWord}
 */
let commentTargetWord = null;
/**
 * The page point (page-local pixels) where the Comment item drops a freestanding note, when neither a highlighted word nor a text selection is the target.
 * Null otherwise. Reset on every `contextMenuFunc`.
 * @type {?{n: number, x: number, y: number}}
 */
let commentNoteTarget = null;
// The page the Add-bookmark item targets, or -1.
// Reset on every `contextMenuFunc`.
let bookmarkTargetPage = -1;

// The page the Rotate items target, or -1.
// Reset on every `contextMenuFunc`.
let rotateTargetPage = -1;

function ensureContextMenu() {
  if (menuNode) return;
  menuNode = createContextMenuHTML();
  document.body.appendChild(menuNode);

  contextMenuSplitWordButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuSplitWordButton'));
  contextMenuReadingButtonElems = Array.from({ length: 9 }, (_, i) => /** @type {HTMLButtonElement} */(document.getElementById(`contextMenuReadingButton${i}`)));
  contextMenuDeleteWordsButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteWordsButton'));
  contextMenuMergeWordsButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuMergeWordsButton'));
  contextMenuMergeColumnsButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuMergeColumnsButton'));
  contextMenuSplitColumnButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuSplitColumnButton'));
  contextMenuSplitRowButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuSplitRowButton'));
  contextMenuMergeRowsButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuMergeRowsButton'));
  contextMenuMergeRowAboveButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuMergeRowAboveButton'));
  contextMenuMergeRowBelowButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuMergeRowBelowButton'));
  contextMenuHeaderRowButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuHeaderRowButton'));
  contextMenuCaptureLinesButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCaptureLinesButton'));
  contextMenuCopyCellsButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCopyCellsButton'));
  contextMenuDeleteLayoutRegionButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteLayoutRegionButton'));
  contextMenuDeleteLayoutTableButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteLayoutTableButton'));
  contextMenuCopyLayoutTableContentsButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCopyLayoutTableContentsButton'));
  contextMenuMergeTablesButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuMergeTablesButton'));
  contextMenuLinkTablesButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuLinkTablesButton'));
  contextMenuUnlinkTablesButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuUnlinkTablesButton'));
  contextMenuSplitTableButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuSplitTableButton'));
  contextMenuAddLayoutTableButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuAddLayoutTableButton'));
  contextMenuDeleteHighlightButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteHighlightButton'));
  contextMenuRedactButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuRedactButton'));
  contextMenuDeleteRedactionButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteRedactionButton'));
  contextMenuDeleteFillItemButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteFillItemButton'));
  contextMenuDeleteTextLinesButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteTextLinesButton'));
  contextMenuDeleteImageButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuDeleteImageButton'));
  contextMenuRedactEverywhereButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuRedactEverywhereButton'));
  contextMenuHighlightButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuHighlightButton'));
  contextMenuUnderlineButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuUnderlineButton'));
  contextMenuStrikethroughButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuStrikethroughButton'));
  contextMenuCommentButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCommentButton'));
  contextMenuBookmarkButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuBookmarkButton'));
  contextMenuIdentifyFontButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuIdentifyFontButton'));
  contextMenuRotatePageLeftButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuRotatePageLeftButton'));
  contextMenuRotatePageRightButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuRotatePageRightButton'));
  contextMenuCopyButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCopyButton'));
  contextMenuEditLineButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuEditLineButton'));
  contextMenuBoldButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuBoldButton'));
  contextMenuItalicButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuItalicButton'));
  contextMenuCopyLineTextButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCopyLineTextButton'));
  contextMenuCopyHighlightButtonElem = /** @type {HTMLButtonElement} */(document.getElementById('contextMenuCopyHighlightButton'));

  // This menu is body-level, so it can't inherit the viewer's `--scribe-*` tokens; contextMenuFunc mirrors them onto it on open to match the app theme.
  // The CSS fallbacks are the light palette, so a token-less embedder still gets sane colors.
  contextMenuStyleElem = document.createElement('style');
  contextMenuStyleElem.textContent = `
    #scribe-context-menu {
      display: none;
      position: fixed;
      z-index: 60;
      width: max-content;
      min-width: 176px;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      ${MENU_PLATE_CSS}
    }
    /* Flex here blockifies the rows, which are shown inline (style.display = 'initial'), so they stack with no inline baseline gaps. */
    #scribe-context-menu .scribe-cm-group {
      display: flex;
      flex-direction: column;
    }
    #scribe-context-menu button {
      width: 100%;
      background: none;
      border: none;
      margin: 0;
      padding: 0;
      font: inherit;
      color: inherit;
      text-align: left;
    }
    #scribe-context-menu .scribe-cm-inner {
      display: flex;
      align-items: center;
      gap: 9px;
      ${MENU_ROW_CSS}
    }
    #scribe-context-menu button:hover .scribe-cm-inner {
      background: var(--scribe-hover, rgba(28, 42, 68, .06));
    }
    #scribe-context-menu .scribe-cm-slot {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 16px;
      height: 16px;
      color: var(--scribe-ink-2, #586170);
    }
    #scribe-context-menu .scribe-cm-slot.scribe-cm-on {
      color: var(--scribe-accent, #1c62d4);
      background: var(--scribe-accent-wash, rgba(28, 98, 212, .14));
      box-shadow: 0 0 0 3px var(--scribe-accent-wash, rgba(28, 98, 212, .14));
      border-radius: 4px;
    }
    #scribe-context-menu .scribe-cm-danger .scribe-cm-slot {
      color: var(--scribe-danger, #d1493d);
    }
    #scribe-context-menu .scribe-cm-danger:hover .scribe-cm-inner {
      background: var(--scribe-danger-soft, #fbe9e7);
      color: var(--scribe-danger, #d1493d);
    }
    #scribe-context-menu .scribe-cm-hint {
      margin-left: auto;
      padding-left: 18px;
      font-size: 11px;
      color: var(--scribe-ink-2, #586170);
      opacity: 0.75;
    }
    #scribe-context-menu .scribe-cm-autoglyph {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      flex: 0 0 auto;
      box-sizing: content-box;
      width: 14px;
      height: 14px;
      padding-left: 18px;
      color: var(--scribe-ink-2, #586170);
      opacity: 0.75;
    }
    #scribe-context-menu button:disabled .scribe-cm-inner {
      opacity: 0.45;
    }
    #scribe-context-menu button:disabled:hover .scribe-cm-inner {
      background: none;
    }
    #scribe-context-menu .scribe-cm-sep {
      ${MENU_SEP_CSS}
    }`;
  document.head.appendChild(contextMenuStyleElem);
}

// The `--scribe-*` tokens mirrored onto the body-level menu on open, since it lives outside the viewer's scoped token definitions and the cascade can't reach it.
const CONTEXT_MENU_TOKENS = ['--scribe-surface', '--scribe-line', '--scribe-ink', '--scribe-ink-2', '--scribe-hover', '--scribe-accent',
  '--scribe-accent-wash', '--scribe-danger', '--scribe-danger-soft', '--scribe-menu-shadow'];

/** Remove the shared context menu, the touch callout, and their styles from the document. */
export const destroyContextMenu = () => {
  hideContextMenu();
  hideTouchCallout();
  menuNode?.remove();
  contextMenuStyleElem?.remove();
  menuNode = null;
  contextMenuStyleElem = null;
  calloutNode?.remove();
  calloutStyleElem?.remove();
  calloutNode = null;
  calloutStyleElem = null;
  _menuViewer = null;
};

// Shared event-listener options for the context menu's auto-dismiss handlers.
// The capture option must match between a listener's addEventListener and removeEventListener calls, so the add and remove sites use these shared constants.
const CAPTURE = { capture: true };
const CAPTURE_PASSIVE = { capture: true, passive: true };

/**
 * Ink-edge overlays marking the context menu's target highlight, one per drawn shape.
 * Separate full-opacity elements sit over the shapes so the edge does not inherit their fill opacity.
 * Appended beside each shape in its layer so page transforms apply and a highlight re-render sweeps them.
 * @type {SVGGElement[]}
 */
let inkEdgeElems = [];

const clearInkEdge = () => {
  for (const el of inkEdgeElems) el.remove();
  inkEdgeElems = [];
};

let dismissListenersActive = false;

let menuViewer = null;

const onMenuDismissPointerDown = (/** @type {Event} */ event) => {
  // A press on the menu activates a button, so leave closing to that button's own click handler.
  if (menuNode && menuNode.contains(/** @type {Node} */ (event.target))) return;
  if (menuViewer && menuViewer._editTextMenuHolds?.(event.target)) return;
  hideContextMenu();
};

const onMenuDismiss = () => hideContextMenu();

const onMenuDismissKeyDown = (/** @type {KeyboardEvent} */ event) => {
  // preventDefault marks the Escape used, so the viewer's mode-exit handler does not also fire.
  if (event.key === 'Escape') { event.preventDefault(); hideContextMenu(); }
};

export const hideContextMenu = () => {
  clearInkEdge();
  if (!menuNode) return;
  if (menuViewer) { menuViewer._editTextMenuHidden?.(); menuViewer = null; }
  contextMenuMergeWordsButtonElem.style.display = 'none';
  contextMenuSplitWordButtonElem.style.display = 'none';
  contextMenuDeleteWordsButtonElem.style.display = 'none';
  for (const btn of contextMenuReadingButtonElems) btn.style.display = 'none';
  contextMenuMergeColumnsButtonElem.style.display = 'none';
  contextMenuSplitColumnButtonElem.style.display = 'none';
  contextMenuSplitColumnButtonElem.disabled = false;
  contextMenuSplitRowButtonElem.style.display = 'none';
  contextMenuMergeRowsButtonElem.style.display = 'none';
  contextMenuMergeRowAboveButtonElem.style.display = 'none';
  contextMenuMergeRowBelowButtonElem.style.display = 'none';
  contextMenuHeaderRowButtonElem.style.display = 'none';
  contextMenuCaptureLinesButtonElem.style.display = 'none';
  contextMenuCopyCellsButtonElem.style.display = 'none';
  contextMenuDeleteLayoutRegionButtonElem.style.display = 'none';
  contextMenuDeleteLayoutTableButtonElem.style.display = 'none';
  contextMenuCopyLayoutTableContentsButtonElem.style.display = 'none';
  contextMenuMergeTablesButtonElem.style.display = 'none';
  contextMenuLinkTablesButtonElem.style.display = 'none';
  contextMenuUnlinkTablesButtonElem.style.display = 'none';
  contextMenuSplitTableButtonElem.style.display = 'none';
  contextMenuAddLayoutTableButtonElem.style.display = 'none';
  contextMenuDeleteHighlightButtonElem.style.display = 'none';
  contextMenuRedactButtonElem.style.display = 'none';
  contextMenuDeleteRedactionButtonElem.style.display = 'none';
  contextMenuDeleteFillItemButtonElem.style.display = 'none';
  contextMenuDeleteTextLinesButtonElem.style.display = 'none';
  contextMenuIdentifyFontButtonElem.style.display = 'none';
  contextMenuDeleteImageButtonElem.style.display = 'none';
  contextMenuHighlightButtonElem.style.display = 'none';
  contextMenuUnderlineButtonElem.style.display = 'none';
  contextMenuStrikethroughButtonElem.style.display = 'none';
  contextMenuCommentButtonElem.style.display = 'none';
  contextMenuBookmarkButtonElem.style.display = 'none';
  contextMenuRotatePageLeftButtonElem.style.display = 'none';
  contextMenuRotatePageRightButtonElem.style.display = 'none';
  contextMenuCopyButtonElem.style.display = 'none';
  contextMenuCopyHighlightButtonElem.style.display = 'none';
  contextMenuEditLineButtonElem.style.display = 'none';
  contextMenuBoldButtonElem.style.display = 'none';
  contextMenuBoldButtonElem.disabled = false;
  contextMenuBoldButtonElem.title = '';
  contextMenuItalicButtonElem.style.display = 'none';
  contextMenuItalicButtonElem.disabled = false;
  contextMenuItalicButtonElem.title = '';
  contextMenuCopyLineTextButtonElem.style.display = 'none';
  contextMenuRedactEverywhereButtonElem.style.display = 'none';
  menuNode.style.display = 'none';
  _menuViewer = null;

  // Stop listening for the dismiss interactions once hidden (attached in contextMenuFunc when shown).
  if (dismissListenersActive) {
    dismissListenersActive = false;
    document.removeEventListener('pointerdown', onMenuDismissPointerDown, CAPTURE);
    document.removeEventListener('scroll', onMenuDismiss, CAPTURE_PASSIVE);
    document.removeEventListener('wheel', onMenuDismiss, CAPTURE_PASSIVE);
    document.removeEventListener('keydown', onMenuDismissKeyDown, CAPTURE);
    window.removeEventListener('resize', onMenuDismiss);
    window.removeEventListener('blur', onMenuDismiss);
  }
};

/** @type {?HTMLDivElement} */
let calloutNode = null;
/** @type {?HTMLStyleElement} */
let calloutStyleElem = null;
/** @type {?HTMLDivElement} */
let calloutRow1 = null;
/** @type {?HTMLDivElement} */
let calloutRow2 = null;
/** @type {Object<string, HTMLButtonElement>} */
const calloutBtns = {};
let calloutDismissActive = false;

export const isContextMenuOpen = () => dismissListenersActive || calloutDismissActive;

const CALLOUT_CHEVRON_SVG = menuIcon('<path d="M6 9.4 12 15l6-5.6"/>');

const CALLOUT_EDIT_SVG = menuIcon('<path d="M5 19h4L18.2 9.8a2 2 0 0 0 0-2.8l-1.2-1.2a2 2 0 0 0-2.8 0L5 15v4Z"/><path d="M12.8 7.2l4 4"/>');

const onCalloutDismissPointerDown = (/** @type {Event} */ event) => {
  if (calloutNode && calloutNode.contains(/** @type {Node} */ (event.target))) return;
  hideTouchCallout();
};
// Scrolling and zooming hide the callout (the OS convention) but keep the selection.
const onCalloutDismiss = () => hideTouchCallout();
const onCalloutDismissKeyDown = (/** @type {KeyboardEvent} */ event) => {
  // preventDefault marks the Escape used, so the viewer's mode-exit handler does not also fire.
  if (event.key === 'Escape') { event.preventDefault(); hideTouchCallout(); }
};

export const hideTouchCallout = () => {
  if (!calloutNode || calloutNode.style.display === 'none') return;
  clearInkEdge();
  calloutNode.style.display = 'none';
  _menuViewer = null;
  if (calloutDismissActive) {
    calloutDismissActive = false;
    document.removeEventListener('pointerdown', onCalloutDismissPointerDown, CAPTURE);
    document.removeEventListener('scroll', onCalloutDismiss, CAPTURE_PASSIVE);
    document.removeEventListener('wheel', onCalloutDismiss, CAPTURE_PASSIVE);
    document.removeEventListener('keydown', onCalloutDismissKeyDown, CAPTURE);
    window.removeEventListener('resize', onCalloutDismiss);
    window.removeEventListener('blur', onCalloutDismiss);
  }
};

/** Open the in-place word editor on a single-word touch selection. */
const calloutEditTextClick = () => {
  const viewer = mv();
  if (!viewer.proofreadEditing) return;
  const words = viewer.getWordsUnderTextSelection();
  if (words.length !== 1) return;
  const kw = words[0];
  // A word with a native-text entry belongs to Edit Text, so Proofread Text opens no editor on it.
  if (viewer.doc && nativeTextForPage(viewer.doc, kw.word.line.page)[kw.word.id]) return;
  viewer.clearTextSelection();
  UiText.addTextInput(kw);
};

/** Delete the tapped highlight/markup group, offering Undo through the host's destructive-action toast. */
const calloutDeleteMarkupClick = () => {
  const viewer = mv();
  const kw = viewer.contextMenuWord;
  const slot = contextMenuMarkupSlot;
  if (!kw) return;
  const isLine = slot === 'line';
  // Removal only clears the words' marks, so the captured objects stay valid for the undo.
  const words = viewer.getUiWords()
    .filter((w) => (isLine
      ? w.markupType && (kw.markupGroupId ? w.markupGroupId === kw.markupGroupId : w.markupRectElem === kw.markupRectElem)
      : w.highlightColor && (kw.highlightGroupId ? w.highlightGroupId === kw.highlightGroupId : w.highlightRectElem === kw.highlightRectElem)));
  const snapshot = {
    color: isLine ? kw.markupColor : kw.highlightColor,
    opacity: isLine ? kw.markupOpacity : kw.highlightOpacity,
    kind: isLine ? (kw.markupType || 'underline') : 'highlight',
    comment: isLine ? kw.markupComment : kw.highlightComment,
  };
  removeHighlightGroup(viewer, kw, slot);
  const label = isLine ? (snapshot.kind === 'strikeout' ? 'Strikethrough' : 'Underline') : 'Highlight';
  // The callout's delete has no hover-to-verify step, so a one-tap mistake needs a one-tap way back.
  viewer._onDestructiveAction?.(`${label} deleted.`, () => {
    if (words.length === 0 || !snapshot.color) return;
    applyHighlight(viewer, words, snapshot.color, snapshot.opacity ?? (isLine ? 1 : 0.5), snapshot.kind);
    if (snapshot.comment) {
      modifyHighlightComment(viewer, words, snapshot.comment, snapshot.kind);
      // The comment landed after the bands drew, so redraw for its mark.
      for (const n of new Set(words.map((w) => w.word.line.page.n))) viewer.renderHighlights(n);
    }
  });
};

function ensureTouchCallout() {
  if (calloutNode) return;
  calloutNode = document.createElement('div');
  calloutNode.id = 'scribe-touch-callout';
  calloutNode.style.display = 'none';

  /**
   * @param {string} key
   * @param {string} label
   * @param {string} slotHTML
   * @param {(event: MouseEvent) => void} onClick
   * @param {boolean} [danger=false]
   */
  const btn = (key, label, slotHTML, onClick, danger = false) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.title = label;
    el.setAttribute('aria-label', label);
    if (danger) el.classList.add('scribe-callout-danger');
    el.innerHTML = `<span class="scribe-callout-slot">${slotHTML}</span>`;
    // hideTouchCallout nulls the target state the verb reads, so the verb runs first.
    el.addEventListener('click', (event) => { onClick(event); hideTouchCallout(); });
    calloutBtns[key] = el;
    return el;
  };

  calloutRow2 = document.createElement('div');
  calloutRow2.className = 'scribe-callout-row scribe-callout-row2';
  calloutRow2.append(
    btn('bookmark', 'Add bookmark', CM_BOOKMARK_SVG, addBookmarkClick),
    btn('redact', 'Redact', CM_REDACT_SVG, redactSelectionClick),
    btn('strike', 'Strikethrough', CM_STRIKE_SVG, strikeoutSelectionClick),
    btn('identify', 'Identify font', CM_IDENTIFY_SVG, identifyFontClick),
    btn('edit', 'Edit text', CALLOUT_EDIT_SVG, calloutEditTextClick),
  );

  calloutRow1 = document.createElement('div');
  calloutRow1.className = 'scribe-callout-row';
  const vr = document.createElement('span');
  vr.className = 'scribe-callout-vr';
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.title = 'More';
  moreBtn.setAttribute('aria-label', 'More');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.innerHTML = `<span class="scribe-callout-slot">${CALLOUT_CHEVRON_SVG}</span>`;
  moreBtn.addEventListener('click', () => {
    const open = calloutRow2.style.display !== 'none';
    calloutRow2.style.display = open ? 'none' : 'flex';
    moreBtn.setAttribute('aria-expanded', String(!open));
    moreBtn.classList.toggle('open', !open);
  });
  calloutBtns.more = moreBtn;
  calloutRow1.append(
    btn('copy', 'Copy', CM_COPY_SVG, copySelectionClick),
    btn('copyhl', 'Copy highlighted text', CM_COPY_SVG, copyHighlightClick),
    btn('highlight', 'Highlight', CM_SWATCH_HTML, highlightSelectionClick),
    btn('underline', 'Underline', CM_UNDERLINE_SVG, underlineSelectionClick),
    btn('comment', 'Comment', CM_COMMENT_SVG, commentSelectionClick),
    vr,
    btn('delete', 'Delete', CM_TRASH_SVG, calloutDeleteMarkupClick, true),
    btn('deletelines', 'Delete lines', CM_TRASH_SVG, deleteTextLinesClick, true),
    btn('deletegraphics', 'Delete', CM_TRASH_SVG, deleteGraphicsClick, true),
    moreBtn,
  );

  calloutNode.append(calloutRow2, calloutRow1);
  document.body.appendChild(calloutNode);

  calloutStyleElem = document.createElement('style');
  calloutStyleElem.textContent = `
    #scribe-touch-callout {
      position: fixed;
      z-index: 60;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      user-select: none;
      -webkit-user-select: none;
      /* The pinned width and the inter-row gap make the container bigger than its rows. */
      pointer-events: none;
    }
    #scribe-touch-callout .scribe-callout-row {
      display: flex;
      align-items: center;
      pointer-events: auto;
      padding: 3px;
      background: var(--scribe-surface, #ffffff);
      border: 1px solid var(--scribe-line, #e4e8ef);
      border-radius: 12px;
      box-shadow: var(--scribe-menu-shadow, 0 1px 2px rgba(20, 30, 60, .10), 0 5px 14px rgba(20, 30, 60, .12));
    }
    /* .flipped (callout below the selection) reverses the rows so the tail row stays on the far side. */
    #scribe-touch-callout.flipped { flex-direction: column-reverse; }
    #scribe-touch-callout button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 42px;
      background: none;
      border: none;
      margin: 0;
      padding: 0;
      border-radius: 9px;
      color: var(--scribe-ink, #1f2530);
      cursor: pointer;
    }
    #scribe-touch-callout button:hover { background: var(--scribe-hover, rgba(28, 42, 68, .06)); }
    #scribe-touch-callout button.open { background: var(--scribe-hover, rgba(28, 42, 68, .06)); }
    #scribe-touch-callout .scribe-callout-slot {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      color: var(--scribe-ink-2, #586170);
    }
    #scribe-touch-callout .scribe-callout-slot svg { width: 20px; height: 20px; }
    #scribe-touch-callout .scribe-cm-swatch {
      width: 18px;
      height: 18px;
      border-radius: 4px;
      box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .18);
    }
    #scribe-touch-callout .scribe-callout-danger .scribe-callout-slot { color: var(--scribe-danger, #d1493d); }
    #scribe-touch-callout .scribe-callout-danger:hover { background: var(--scribe-danger-soft, #fbe9e7); }
    #scribe-touch-callout .scribe-callout-vr {
      width: 1px;
      height: 26px;
      background: var(--scribe-line, #e4e8ef);
      margin: 0 2px;
    }
    #scribe-touch-callout button.open .scribe-callout-slot { transform: rotate(180deg); }`;
  document.head.appendChild(calloutStyleElem);
}

/**
 * Open the touch callout on the current selection, a tapped highlight/markup group, or the graphics-edit selection.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {'selection'|'markup'|'graphics'} kind
 * @param {?import('./viewerWordObjects.js').UiOcrWord} [kw] - The tapped group's word (markup kind).
 * @param {'highlight'|'line'} [slot='highlight'] - Which of the word's marks was tapped (markup kind).
 */
export const showTouchCallout = (viewer, kind, kw = null, slot = 'highlight') => {
  if (viewer.state.layoutMode) return;
  ensureTouchCallout();
  hideContextMenu();
  clearInkEdge();
  viewer._dismissTransientPopovers?.();
  _menuViewer = viewer;

  /** @type {?{left: number, top: number, right: number, bottom: number}} */
  let anchor = null;
  /** @type {Object<string, boolean>} */
  const show = {
    copy: false,
    copyhl: false,
    highlight: false,
    underline: false,
    comment: false,
    delete: false,
    deletelines: false,
    deletegraphics: false,
    bookmark: false,
    redact: false,
    strike: false,
    identify: false,
    edit: false,
  };

  const editingEnabled = !!(viewer.opt && viewer.opt.enablePageEditing);
  if (kind === 'graphics') {
    const counts = viewer._graphicsEditSelectedCounts ? viewer._graphicsEditSelectedCounts() : { count: 0, images: 0, paths: 0 };
    anchor = counts.count > 0 && viewer._graphicsEditSelectionAnchor ? viewer._graphicsEditSelectionAnchor() : null;
    if (!anchor) { hideTouchCallout(); return; }
    viewer.contextMenuWord = null;
    commentTargetWord = null;
    commentNoteTarget = null;
    bookmarkTargetPage = -1;
    show.deletegraphics = true;
    const label = graphicsDeleteLabel(counts);
    calloutBtns.deletegraphics.title = label;
    calloutBtns.deletegraphics.setAttribute('aria-label', label);
  } else if (kind === 'selection') {
    if (!viewer.hasTextSelection() || !viewer.useCustomSelection) { hideTouchCallout(); return; }
    anchor = viewer.textSel.selectionClientRect();
    viewer.contextMenuWord = null;
    commentTargetWord = null;
    commentNoteTarget = null;
    const startPage = viewer.textSel.range?.kind === 'linear' ? viewer.textSel.range.start.n : -1;
    bookmarkTargetPage = (viewer._addBookmark && editingEnabled) ? startPage : -1;
    show.copy = true;
    show.highlight = !!viewer._highlightColor;
    show.underline = true;
    show.strike = true;
    show.comment = !!viewer._openCommentEditor && show.highlight;
    show.redact = !!viewer._redactEnabled;
    // On the phone the mode's docked verb bar owns the editing verbs, and the callout keeps only the reading ones.
    show.deletelines = !!viewer._editTextActive && !viewer._phoneUi && !!viewer._editTextSelectedLines
      && viewer._editTextSelectedLines().length > 0;
    show.bookmark = bookmarkTargetPage >= 0;
    show.identify = !!viewer._inspectIdentify;
    // Resolving the words is O(selection), so gate on a small single-page range first.
    if (viewer.proofreadEditing && viewer.textSel.range?.kind === 'linear') {
      const r = viewer.textSel.range;
      if (r.start.n === r.end.n && r.end.off - r.start.off <= 40) {
        const words = viewer.getWordsUnderTextSelection();
        // A word with a native-text entry belongs to Edit Text, so Proofread Text offers no editor on it.
        show.edit = words.length === 1 && !(viewer.doc && nativeTextForPage(viewer.doc, words[0].word.line.page)[words[0].word.id]);
      }
    }
  } else {
    if (!kw) { hideTouchCallout(); return; }
    viewer.contextMenuWord = kw;
    contextMenuMarkupSlot = slot;
    commentTargetWord = kw;
    commentNoteTarget = null;
    bookmarkTargetPage = -1;
    show.copyhl = true;
    show.comment = !!viewer._openCommentEditor;
    show.delete = true;
    const groupId = slot === 'line' ? kw.markupGroupId : kw.highlightGroupId;
    const rectElem = slot === 'line' ? kw.markupRectElem : kw.highlightRectElem;
    /** @type {SVGPathElement[]} */
    let bands = [];
    if (groupId) {
      for (const map of viewer._highlightRectsByGroup) {
        const arr = map && map.get(groupId);
        if (arr) bands.push(...arr);
      }
    } else if (rectElem) {
      bands = [rectElem];
    }
    inkEdgeElems = createInkEdges(bands);
    let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
    for (const band of bands) {
      const r = band.getBoundingClientRect();
      left = Math.min(left, r.left);
      top = Math.min(top, r.top);
      right = Math.max(right, r.right);
      bottom = Math.max(bottom, r.bottom);
    }
    if (left !== Infinity) {
      anchor = {
        left, top, right, bottom,
      };
    }
  }

  if (!anchor) { hideTouchCallout(); return; }
  viewer.contextMenuPointer = viewer.clientToContent((anchor.left + anchor.right) / 2, (anchor.top + anchor.bottom) / 2);

  for (const [key, el] of Object.entries(calloutBtns)) {
    if (key === 'more') continue;
    el.style.display = show[key] ? '' : 'none';
  }
  const tailCount = ['bookmark', 'redact', 'strike', 'identify', 'edit'].filter((k) => show[k]).length;
  calloutBtns.more.style.display = tailCount > 0 ? '' : 'none';
  calloutBtns.more.setAttribute('aria-expanded', 'false');
  calloutBtns.more.classList.remove('open');
  /** @type {HTMLDivElement} */ (calloutRow2).style.display = 'none';
  const vrElem = /** @type {HTMLElement} */ (calloutNode.querySelector('.scribe-callout-vr'));
  vrElem.style.display = ((show.delete || show.deletelines || show.deletegraphics || tailCount > 0) && (show.copy || show.copyhl || show.highlight)) ? '' : 'none';
  if (show.highlight) {
    /** @type {HTMLElement} */ (calloutBtns.highlight.querySelector('.scribe-cm-swatch')).style.background = viewer._highlightColor;
  }

  // Theme tokens, mirrored like the context menu's (the callout is body-level, outside the viewer's scope).
  const tokenStyles = getComputedStyle(viewer.scrollContainer);
  for (const token of CONTEXT_MENU_TOKENS) {
    const value = tokenStyles.getPropertyValue(token);
    if (value) calloutNode.style.setProperty(token, value);
    else calloutNode.style.removeProperty(token);
  }

  const hostRect = viewer.outerElem ? viewer.outerElem.getBoundingClientRect() : {
    left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight,
  };
  // Show before measuring: a display:none node has no size.
  calloutNode.style.display = 'flex';
  calloutNode.classList.remove('flipped');
  // Measured with the tail row open so placement reserves its room.
  // Pinning that width keeps the bar centered on the selection when the tail row is the wider row.
  calloutNode.style.width = '';
  if (tailCount > 0) /** @type {HTMLDivElement} */ (calloutRow2).style.display = 'flex';
  const { width: cw, height: ch } = calloutNode.getBoundingClientRect();
  /** @type {HTMLDivElement} */ (calloutRow2).style.display = 'none';
  calloutNode.style.width = `${cw}px`;
  if (anchor.top - ch - 10 >= hostRect.top + 8) {
    // Pinned by the bar's bottom edge so the tail row opens upward, away from the selected text below it.
    calloutNode.style.bottom = `${window.innerHeight - (anchor.top - 10)}px`;
    calloutNode.style.top = 'auto';
  } else {
    calloutNode.classList.add('flipped');
    // The 26px drop clears the selection's end grips.
    const top = Math.min(anchor.bottom + 26, hostRect.bottom - ch - 8);
    calloutNode.style.top = `${Math.max(hostRect.top + 8, top)}px`;
    calloutNode.style.bottom = 'auto';
  }
  const left = Math.max(hostRect.left + 8, Math.min((anchor.left + anchor.right) / 2 - cw / 2, hostRect.right - cw - 8));
  calloutNode.style.left = `${left}px`;

  if (!calloutDismissActive) {
    calloutDismissActive = true;
    document.addEventListener('pointerdown', onCalloutDismissPointerDown, CAPTURE);
    document.addEventListener('scroll', onCalloutDismiss, CAPTURE_PASSIVE);
    document.addEventListener('wheel', onCalloutDismiss, CAPTURE_PASSIVE);
    document.addEventListener('keydown', onCalloutDismissKeyDown, CAPTURE);
    window.addEventListener('resize', onCalloutDismiss);
    window.addEventListener('blur', onCalloutDismiss);
  }
};

/** Pin the font that drew the word under the cursor, or the selection's first word, through the mode's installed hook. */
const identifyFontClick = () => {
  const viewer = mv();
  hideContextMenu();
  const kw = viewer.contextMenuWord || viewer.getWordsUnderTextSelection?.()[0] || null;
  if (kw && viewer._inspectIdentify) viewer._inspectIdentify(kw);
};

export const contextMenuFunc = (viewer, event) => {
  // One target surface at a time.
  hideTouchCallout();
  // The DOM selection engine leaves a native browser text selection, so bail before the preventDefault below to let the browser's own right-click menu act on it.
  if (!viewer.useCustomSelection && !viewer.enableCanvasSelection) { hideContextMenu(); return; }
  // A right-click inside a text field (a note or comment editor, a rename box) keeps the browser's native edit menu rather than ours.
  const editableTarget = /** @type {?HTMLElement} */ (event.target);
  if (editableTarget && (editableTarget.tagName === 'INPUT' || editableTarget.tagName === 'TEXTAREA' || editableTarget.isContentEditable)) return;
  ensureContextMenu();
  _menuViewer = viewer;
  try {
    if (viewer._editTextActive) {
      const lineTarget = viewer._editTextMenuTarget
        ? viewer._editTextMenuTarget(event.clientX, event.clientY) : null;
      const selectedCount = !lineTarget && viewer._editTextSelectedLines
        ? viewer._editTextSelectedLines().length : 0;
      if (!lineTarget && selectedCount === 0) {
        event.preventDefault();
        hideContextMenu();
        return;
      }
      // Edit Line acts on the line under the cursor, so a menu opened over blank space omits it.
      if (lineTarget) contextMenuEditLineButtonElem.style.display = 'initial';
      contextMenuCopyLineTextButtonElem.style.display = 'initial';
      if (viewer._editTextStyleState) {
        /** @type {Array<['bold'|'italic', HTMLButtonElement]>} */
        const styleRows = [['bold', contextMenuBoldButtonElem], ['italic', contextMenuItalicButtonElem]];
        for (const [prop, btn] of styleRows) {
          const s = viewer._editTextStyleState(prop);
          btn.style.display = 'initial';
          btn.disabled = s.locked;
          btn.title = s.locked ? `This font is only available in ${prop}.` : '';
          setMenuToggled(btn, s.on);
        }
      }
      contextMenuDeleteTextLinesButtonElem.style.display = 'initial';
      showMenuForEvent(viewer, event, null);
      return;
    }
    if (viewer._graphicsEditActive) {
      const graphicsTarget = viewer._graphicsEditMenuTarget
        ? viewer._graphicsEditMenuTarget(event.clientX, event.clientY) : null;
      const counts = graphicsTarget
        || (viewer._graphicsEditSelectedCounts ? viewer._graphicsEditSelectedCounts() : { count: 0, images: 0, paths: 0 });
      if (counts.count === 0) {
        event.preventDefault();
        hideContextMenu();
        return;
      }
      /** @type {HTMLElement} */ (contextMenuDeleteImageButtonElem.querySelector('.scribe-cm-lbl'))
        .textContent = graphicsDeleteLabel(counts);
      contextMenuDeleteImageButtonElem.style.display = 'initial';
      showMenuForEvent(viewer, event, null);
      return;
    }
    const pointerRelative = viewer.clientToContent(event.clientX, event.clientY);
    const fillItemTarget = !viewer.state.layoutMode ? fillItemFromTarget(event.target) : null;
    let targetObj = eventTargetObj(event);
    if (viewer.enableCanvasSelection && viewer._pressMode === 'select' && !viewer.state.layoutMode
      && targetObj instanceof UiOcrWord && !viewer.CanvasSelection.getUiWords().includes(targetObj)) {
      viewer.destroyControls();
      selectWords(viewer, [targetObj]);
      UiOcrWord.updateUI();
      updateHighlightGroupOutline(viewer);
    }
    // Fill bands and markup bars are pointer-transparent, so a right-click over one lands on no word element.
    if (!viewer.state.layoutMode && !fillItemTarget && !(targetObj instanceof UiOcrWord && (targetObj.highlightColor || targetObj.markupType))) {
      if (viewer.textSel) {
        // Painted bands stop at the glyphs, so hit-testing them would leave the leading between two rows of one highlight untargetable.
        targetObj = viewer.textSel.hitTestHighlight(event.clientX, event.clientY)?.kw ?? targetObj;
      } else {
        // One shape spans every line of its markup, so its box would also take a click beside a short last line.
        for (const kw of viewer.getUiWords()) {
          const shape = kw.highlightRectElem || kw.markupRectElem;
          const toShape = shape && shape.getScreenCTM();
          if (!shape || !toShape) continue;
          const at = new DOMPoint(event.clientX, event.clientY).matrixTransform(toShape.inverse());
          if (shape.isPointInFill(at)) {
            targetObj = kw;
            break;
          }
        }
      }
    }

    const selectedUiWords = viewer.CanvasSelection.getUiWords();
    const selectedWords = selectedUiWords.map((x) => x.word);
    let selectedColumns = viewer.CanvasSelection.getUiDataColumns();
    const selectedRegions = viewer.CanvasSelection.getUiRegions();

    // A right-click makes the column under it the selection, so the table items enable without a prior left-click.
    /** @type {?UiDataColumn} */
    let rightClickColumn = targetObj instanceof UiDataColumn ? targetObj : null;
    if (targetObj instanceof UiDataRowSep && targetObj.draggable) {
      const { uiTable } = /** @type {UiDataRowSep} */ (targetObj);
      const pageX = viewer.clientToLocal(uiTable.layoutDataTable.page.n, 0, event.clientX, event.clientY).x;
      const { columns } = uiTable;
      rightClickColumn = columns.find((col) => pageX >= col.layoutBox.coords.left && pageX <= col.layoutBox.coords.right) || columns[0];
    }
    if (!viewer.state.tablePreview && rightClickColumn && !selectedColumns.some((c) => c.layoutBox.id === rightClickColumn.layoutBox.id)) {
      viewer.CanvasSelection.deselectAll();
      viewer.CanvasSelection.selectLayoutBoxes([rightClickColumn]);
      UiLayout.updateUI();
      selectedColumns = viewer.CanvasSelection.getUiDataColumns();
    }

    viewer.contextMenuPointer = pointerRelative;

    // Copy, Highlight, and markup are read-only-safe, so none is gated on the editor-only enableCanvasSelection flag.
    // Gating on getWordsUnderTextSelection() would build every page's word objects when the whole document is selected.
    const hasTextSelection = !viewer.state.layoutMode && viewer.hasTextSelection();
    const enableCopy = hasTextSelection;
    const enableHighlight = hasTextSelection && !!viewer._highlightColor;
    const enableMarkup = hasTextSelection;
    // Deleting a redaction is not editor-gated: a mark changes what an export contains, so any viewer must be able to remove it.
    const enableRedact = hasTextSelection && !!viewer._redactEnabled;
    // Only a short selection reads as a term worth redacting everywhere.
    // The label carries no match count, since nothing has scanned yet and a number would promise work not done.
    redactEverywhereTerm = '';
    if (enableRedact && viewer._automatePanel?.automations) {
      const raw = viewer.useCustomSelection ? viewer.textSel.getText() : (window.getSelection()?.toString() ?? '');
      const term = raw.replace(/\s+/g, ' ').trim();
      if (term && term.length <= 40 && term.split(' ').length <= 3) redactEverywhereTerm = term;
    }
    const enableRedactEverywhere = !!redactEverywhereTerm;
    // Mouse line selection in edit-text mode is box-based, but touch still routes through the engine's text selection.
    // _editTextSelectedLines() resolves both, so this gate needs no hasTextSelection check.
    const enableDeleteTextLines = !!viewer._editTextActive
      && !!viewer._editTextSelectedLines && viewer._editTextSelectedLines().length > 0;
    redactTarget = !viewer.state.layoutMode ? hitTestRedaction(viewer, event.clientX, event.clientY) : null;
    const enableDeleteRedaction = !!redactTarget;
    const enableDeleteFillItem = !!fillItemTarget;

    let enableSplitWord = false;
    let enableMergeWords = false;
    let enableDeleteWords = false;
    let enableDeleteHighlight = false;
    let enableCopyHighlight = false;
    // Word editing (split / merge / delete) is gated on the proof mode's flag or the editor-only canvas selection.
    // Deleting a highlight is not, so the read-only viewer still offers it.
    const wordEditing = viewer.enableCanvasSelection || viewer.proofreadEditing;
    if (wordEditing && !viewer.state.layoutMode && selectedUiWords.length > 0) enableDeleteWords = true;
    if (!viewer.state.layoutMode && targetObj instanceof UiOcrWord) {
      viewer.contextMenuWord = targetObj;
      if (targetObj.highlightColor || targetObj.markupType) {
        enableDeleteHighlight = true;
        enableCopyHighlight = true;
        // Fill first when the word carries both, matching the comment card's click priority.
        contextMenuMarkupSlot = targetObj.highlightColor ? 'highlight' : 'line';
      }
    }
    // The proof mode's spans take no pointer events, so the word under a right-click comes from the selection engine's hit test.
    const editTarget = targetObj instanceof UiOcrWord ? targetObj
      : (wordEditing && !viewer.state.layoutMode ? (viewer.textSel?.wordAt?.(event.clientX, event.clientY) || null) : null);
    if (wordEditing && editTarget) {
      viewer.contextMenuWord = editTarget;
      // The labels must follow `pickReading`'s order, since each row applies the reading at its own index.
      const others = scribe.utils.ocr.groupReadings(editTarget.word).filter((group) => !group.own);
      others.slice(0, contextMenuReadingButtonElems.length).forEach((group, i) => {
        const btn = contextMenuReadingButtonElems[i];
        /** @type {HTMLElement} */ (btn.querySelector('.scribe-cm-lbl')).textContent = `Use “${group.text}”`;
        btn.style.display = 'initial';
      });
      if (selectedUiWords.length < 2) {
        UiText._lastPointerClient = { x: event.clientX, y: event.clientY };
        const cursorIndex = UiOcrWord.getCursorIndex(editTarget);
        if (cursorIndex > 0 && cursorIndex < editTarget.word.text.length) {
          enableSplitWord = true;
        }
      } else {
        const adjacentWords = scribe.utils.checkOcrWordsAdjacent(selectedWords);
        if (adjacentWords) enableMergeWords = true;
      }
    }

    // Add comment and Add bookmark are offered on a right-click anywhere over a loaded page in an editable viewer,
    // so a click on blank space still gets a useful menu instead of the browser's default.
    const hasDoc = !!(viewer.doc && viewer.doc.pageMetrics && viewer.doc.pageMetrics.length);
    const editingEnabled = !!(viewer.opt && viewer.opt.enablePageEditing);
    const addTableOffered = hasDoc && viewer.state.layoutMode && !viewer.state.tablePreview
      && !!viewer._armAddLayoutTable && !(targetObj instanceof UiDataColumn);
    const addTablePoint = addTableOffered ? viewer.clientToPage(event.clientX, event.clientY) : null;
    const enableAddTable = !!addTablePoint && addTablePoint.n >= 0;
    // The page point under the cursor, shared by the freestanding-note and add-bookmark actions.
    // null past the last page (clientToPage returns n = -1 there), so the void below the pages offers neither.
    const rawPoint = (hasDoc && !viewer.state.layoutMode) ? viewer.clientToPage(event.clientX, event.clientY) : null;
    const pagePoint = rawPoint && rawPoint.n >= 0 ? rawPoint : null;

    // Comment: edit a highlighted word's comment, comment on a highlightable text selection, or (with neither) drop a freestanding note at the click point.
    // The first two need the highlight tool's editor.
    // The note also needs editing on.
    const canComment = !!viewer._openCommentEditor;
    let enableComment = false;
    let commentLabel = 'Add comment';
    commentTargetWord = null;
    commentNoteTarget = null;
    if (!viewer.state.layoutMode) {
      if (canComment && targetObj instanceof UiOcrWord && (targetObj.highlightColor || targetObj.markupType)) {
        enableComment = true;
        const existing = targetObj.highlightColor ? targetObj.highlightComment : targetObj.markupComment;
        commentLabel = existing ? 'Edit comment' : 'Add comment';
        commentTargetWord = targetObj;
      } else if (canComment && enableHighlight) {
        enableComment = true;
      } else if (editingEnabled && pagePoint && viewer._openNoteEditor) {
        enableComment = true;
        commentNoteTarget = pagePoint;
      }
    }

    // The custom selection engine draws no word spans, so a word off a highlight or markup comes from its hit test.
    const inspectTarget = viewer._inspectIdentify && !viewer.state.layoutMode
      ? (targetObj instanceof UiOcrWord ? targetObj : (viewer.textSel?.wordAt?.(event.clientX, event.clientY) || null)) : null;
    const enableIdentifyFont = !!inspectTarget;
    if (enableIdentifyFont) viewer.contextMenuWord = inspectTarget;

    // Add bookmark: point a new outline entry at the page under the cursor.
    // Available only in the editor, where the host installs `_addBookmark`.
    const enableBookmark = !!viewer._addBookmark && editingEnabled && !!pagePoint;
    bookmarkTargetPage = enableBookmark ? pagePoint.n : -1;

    // A page-level action, so a right-click targeting a selection, highlight, fill item, or redaction omits it.
    const enableRotatePage = editingEnabled && !!pagePoint && !hasTextSelection && !fillItemTarget && !redactTarget
      && !(targetObj instanceof UiOcrWord && (targetObj.highlightColor || targetObj.markupType));
    rotateTargetPage = enableRotatePage ? pagePoint.n : -1;

    const selectedTables = viewer.CanvasSelection.getDataTables();

    let enableMergeTables = false;
    let enableMergeColumns = false;
    let enableSplit = false;
    let enableCaptureLines = false;
    let enableDeleteRegion = false;
    let enableDeleteTable = false;
    let enableCopyTableContents = false;
    let enableSplitTable = false;
    let enableSplitRow = false;
    let enableMergeRows = false;
    let enableMergeRowAbove = false;
    let enableMergeRowBelow = false;
    let enableHeaderRow = false;
    let headerRowOn = false;
    let splitRowLabel = 'Split Row';
    let mergeRowsLabel = 'Merge Rows';
    let splitColumnLabel = 'Split Column';
    let splitColumnDisabled = false;
    tableMenuTarget = null;
    const letter = (/** @type {number} */ i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[i] || String(i + 1);
    const sheetRows = (/** @type {import('./viewerLayoutTable.js').UiDataTable} */ uiTable, /** @type {number} */ lo, /** @type {number} */ hi) => {
      const first = uiTable.previewRowNums[lo];
      const last = uiTable.previewRowNums[hi];
      if (first == null || last == null) return '';
      return lo === hi ? ` ${first}` : ` ${first}–${last}`;
    };
    const rowAt = (/** @type {{rowBottomArr: Array<number>}} */ content, /** @type {number} */ y) => {
      for (let i = 0; i < content.rowBottomArr.length; i++) if (y < content.rowBottomArr[i]) return i;
      return content.rowBottomArr.length - 1;
    };

    // A column selection left over from the page view must not surface the layout verbs over the spreadsheet.
    if (viewer.state.tablePreview) {
      // Sheet-view verbs are populated below after resolving the preview selection.
    } else if (selectedTables.length === 1) {
      const clickPoint = viewer.clientToLocal(selectedTables[0].page.n, 0, event.clientX, event.clientY);
      if (targetObj instanceof UiDataColumn && targetObj.uiTable.tableContent && targetObj.uiTable.tableContent.rowBottomArr.length > 0) {
        const uiTable = targetObj.uiTable;
        const content = uiTable.tableContent;
        const r = rowAt(content, clickPoint.y);
        tableMenuTarget = {
          uiTable, r, r2: r, c: uiTable.columns.indexOf(targetObj), x: clickPoint.x, y: clickPoint.y,
        };
        if (scribe.utils.tableRowTextGaps(content.rowWordArr[r].flat()).length > 0) { enableSplitRow = true; splitRowLabel = 'Split Row here'; }
        enableMergeRowAbove = r > 0;
        enableMergeRowBelow = r < content.rowBottomArr.length - 1;
        if (!uiTable.layoutDataTable.continuesPrev) { enableHeaderRow = true; headerRowOn = r < (uiTable.layoutDataTable.headerRows ?? 1); }
      } else if (targetObj instanceof UiDataRowSep && targetObj.draggable && targetObj.uiTable.tableContent) {
        const uiTable = targetObj.uiTable;
        const i = targetObj.index;
        tableMenuTarget = {
          uiTable, r: i, r2: i + 1, c: Math.max(0, uiTable.columns.indexOf(selectedColumns[0])), x: clickPoint.x, y: clickPoint.y,
        };
        enableMergeRows = true;
        mergeRowsLabel = `Merge Rows ${i + 1}–${i + 2}`;
      }
      const adjacentColumns = checkDataColumnsAdjacent(selectedColumns);
      if (selectedColumns.length > 1 && adjacentColumns) enableMergeColumns = true;
      if (selectedColumns.length === 1) enableSplit = true;
      if (selectedColumns.length > 0) enableCaptureLines = true;
      if (selectedRegions.length > 0) enableDeleteRegion = true;
      if (selectedColumns.length > 0 && adjacentColumns && selectedColumns.length < selectedTables[0].boxes.length) enableSplitTable = true;
      // Delete Table acts on the whole table from any column, so any column selection offers it.
      if (selectedColumns.length > 0) enableDeleteTable = true;
      if (selectedColumns.length > 0 && selectedColumns.length === selectedColumns[0].uiTable.columns.length) enableCopyTableContents = true;
    } else if (selectedTables.length > 1 && checkDataTablesAdjacent(selectedTables)) {
      enableMergeTables = true;
    } else if (selectedRegions.length > 0) {
      enableDeleteRegion = true;
    }
    linkTargetTable = viewer.state.tablePreview || selectedTables.length === 0 ? null : resolveLinkCandidate(viewer, selectedTables);
    unlinkTargetTable = viewer.state.tablePreview || selectedTables.length === 0 ? null : resolveUnlinkCandidate(viewer, selectedTables);

    const sheetEl = viewer.state.tablePreview && event.target instanceof HTMLElement ? event.target : null;
    const cellEl = sheetEl ? sheetEl.closest('[data-scribe-tp-cell]') : null;
    const onCol = !!sheetEl && !!sheetEl.closest('[data-scribe-tp-col]');
    const onRow = !!sheetEl && !!sheetEl.closest('[data-scribe-tp-row]');

    // A right-click outside the current cell range moves the selection to that cell first, the spreadsheet convention.
    let enableCopyCells = false;
    if (sheetEl) {
      let fragTable = null;
      if (targetObj instanceof UiDataColumn) {
        fragTable = targetObj.layoutBox.table;
      } else if (cellEl || onCol || onRow) {
        const gi = (viewer._overlayGroups || []).findIndex((g) => g && g.contains(sheetEl));
        const chain = scribe.tableChains(viewer.doc.layoutDataTables.pages)
          .find((c) => c.some((f) => f.table.id === viewer.state.activeTableId));
        fragTable = (gi >= 0 && chain ? chain.find((f) => f.n === gi) : null)?.table || null;
      }
      unlinkTargetTable = fragTable?.continuesPrev ? fragTable : null;

      if (cellEl instanceof HTMLElement) {
        const [r, c] = (cellEl.dataset.scribeTpCell || '').split(',').map(Number);
        const sel = viewer._tpSel;
        const inRange = sel && sel.id === fragTable?.id && r >= Math.min(sel.r, sel.r2) && r <= Math.max(sel.r, sel.r2)
          && c >= Math.min(sel.c, sel.c2) && c <= Math.max(sel.c, sel.c2);
        if (!inRange) cellEl.click();
        enableCopyCells = true;
      } else if (onCol || onRow) {
        // The rail's own listener has already moved the selection to the letter or number under the pointer.
        enableCopyCells = true;
      } else if (targetObj instanceof UiDataColumn) {
        // Off the active sheet's cell grid, so the press is forwarded to the column's own handler, which makes that table the active sheet and selects the cell under the pointer.
        targetObj.el.dispatchEvent(new MouseEvent('click', { button: 0, clientX: event.clientX, clientY: event.clientY }));
        enableCopyCells = viewer._tpSel?.id === targetObj.layoutBox.table.id;
      }
    }

    // The copy-cells flag doubles as the test that this right-click landed on the sheet's own surfaces rather than blank page.
    let previewMergeLabel = '';
    if (enableCopyCells && !onRow && getTablePreviewMergeColumns(viewer)) {
      enableMergeColumns = true;
      const sel = viewer._tpSel;
      previewMergeLabel = `Merge Columns ${letter(Math.min(sel.c, sel.c2))}–${letter(Math.max(sel.c, sel.c2))}`;
    }
    if (viewer.state.tablePreview && targetObj instanceof UiDataRowSep && targetObj.draggable && targetObj.uiTable.tableContent) {
      const i = targetObj.index;
      tableMenuTarget = {
        uiTable: targetObj.uiTable, r: i, r2: i + 1, c: 0, x: null, y: null,
      };
      enableMergeRows = true;
      mergeRowsLabel = `Merge Rows${sheetRows(targetObj.uiTable, i, i + 1)}`;
    }
    if (enableCopyCells && viewer._tpSel) {
      const sel = viewer._tpSel;
      const uiTable = viewer.getUiDataTables().find((t) => t.layoutDataTable.id === sel.id);
      const content = uiTable?.tableContent;
      if (uiTable && content && content.rowBottomArr.length > 0) {
        const rLo = Math.min(sel.r, sel.r2);
        const rHi = Math.max(sel.r, sel.r2);
        const cLo = Math.min(sel.c, sel.c2);
        const clickPoint = viewer.clientToLocal(uiTable.layoutDataTable.page.n, 0, event.clientX, event.clientY);
        tableMenuTarget = {
          uiTable, r: rLo, r2: rHi, c: cLo, x: cellEl ? clickPoint.x : null, y: cellEl ? clickPoint.y : null,
        };
        if (!onCol) {
          if (rLo === rHi && scribe.utils.tableRowTextGaps(content.rowWordArr[rLo].flat()).length > 0) { enableSplitRow = true; splitRowLabel = `Split Row${sheetRows(uiTable, rLo, rLo)}`; }
          if (rHi > rLo) { enableMergeRows = true; mergeRowsLabel = `Merge Rows${sheetRows(uiTable, rLo, rHi)}`; }
          if (!uiTable.layoutDataTable.continuesPrev) { enableHeaderRow = true; headerRowOn = rHi < (uiTable.layoutDataTable.headerRows ?? 1); }
        }
        if (sel.c === sel.c2 && cellEl) {
          enableSplit = true;
          splitColumnLabel = `Split Column ${letter(cLo)} here`;
        } else if (sel.c === sel.c2 && onCol) {
          const spans = content.rowWordArr.flatMap((row) => row[cLo] || []).map((w) => [w.bbox.left, w.bbox.right]).sort((a, b) => a[0] - b[0]);
          /** @type {Array<[number, number]>} */
          const merged = [];
          for (const [s, e] of spans) {
            const last = merged[merged.length - 1];
            if (last && s <= last[1]) last[1] = Math.max(last[1], e);
            else merged.push([s, e]);
          }
          let best = null;
          for (let i = 1; i < merged.length; i++) {
            const w = merged[i][0] - merged[i - 1][1];
            if (w > 0 && (!best || w > best.w)) best = { w, x: (merged[i - 1][1] + merged[i][0]) / 2 };
          }
          enableSplit = true;
          splitColumnLabel = `Split Column ${letter(cLo)}`;
          splitColumnDisabled = !best;
          if (best) tableMenuTarget.gapX = best.x;
        }
      }
    }

    if (!(enableAddTable || enableCopyCells || enableMergeColumns || enableSplit || enableCaptureLines
      || enableSplitRow || enableMergeRows || enableMergeRowAbove || enableMergeRowBelow || enableHeaderRow
      || enableDeleteRegion || enableDeleteTable || enableCopyTableContents || enableMergeTables || enableSplitTable
      || enableSplitWord || enableMergeWords || enableDeleteWords || enableDeleteHighlight || enableCopyHighlight || enableHighlight || enableMarkup || enableComment || enableBookmark || enableCopy
      || enableRedact || enableDeleteRedaction || enableDeleteFillItem || enableDeleteTextLines || enableRotatePage || enableRedactEverywhere || enableIdentifyFont)) return;

    // Not btn.textContent, which would wipe the icon slot.
    const setMenuLabel = (btn, text) => { /** @type {HTMLElement} */ (btn.querySelector('.scribe-cm-lbl')).textContent = text; };

    if (enableCopy) contextMenuCopyButtonElem.style.display = 'initial';
    if (enableIdentifyFont) contextMenuIdentifyFontButtonElem.style.display = 'initial';
    if (enableCopyCells) contextMenuCopyCellsButtonElem.style.display = 'initial';
    if (enableCopyHighlight) {
      setMenuLabel(contextMenuCopyHighlightButtonElem, contextMenuMarkupSlot === 'line' ? 'Copy Marked Text' : 'Copy Highlighted Text');
      contextMenuCopyHighlightButtonElem.style.display = 'initial';
    }
    if (enableHighlight) {
      /** @type {SVGPathElement} */ (contextMenuHighlightButtonElem.querySelector('.scribe-hl-tip')).style.fill = viewer._highlightColor;
      contextMenuHighlightButtonElem.style.display = 'initial';
    }
    if (enableMarkup) {
      contextMenuUnderlineButtonElem.style.display = 'initial';
      contextMenuStrikethroughButtonElem.style.display = 'initial';
    }
    if (enableRedact) contextMenuRedactButtonElem.style.display = 'initial';
    if (enableRedactEverywhere) {
      const shown = redactEverywhereTerm.length > 24 ? `${redactEverywhereTerm.slice(0, 24)}…` : redactEverywhereTerm;
      setMenuLabel(contextMenuRedactEverywhereButtonElem, `Redact "${shown}" everywhere…`);
      contextMenuRedactEverywhereButtonElem.style.display = 'initial';
    }
    if (enableDeleteRedaction) contextMenuDeleteRedactionButtonElem.style.display = 'initial';
    if (enableDeleteFillItem) {
      // The Delete row acts on the selection, not on the right-click target.
      selectFillItem(viewer, fillItemTarget.n, fillItemTarget.row);
      contextMenuDeleteFillItemButtonElem.style.display = 'initial';
    }
    if (enableDeleteTextLines) contextMenuDeleteTextLinesButtonElem.style.display = 'initial';
    if (enableComment) {
      setMenuLabel(contextMenuCommentButtonElem, commentLabel);
      contextMenuCommentButtonElem.style.display = 'initial';
    }
    if (enableBookmark) contextMenuBookmarkButtonElem.style.display = 'initial';
    if (enableRotatePage) {
      contextMenuRotatePageLeftButtonElem.style.display = 'initial';
      contextMenuRotatePageRightButtonElem.style.display = 'initial';
    }
    if (enableMergeWords) contextMenuMergeWordsButtonElem.style.display = 'initial';
    if (enableSplitWord) contextMenuSplitWordButtonElem.style.display = 'initial';
    if (enableDeleteWords) contextMenuDeleteWordsButtonElem.style.display = 'initial';
    if (enableMergeColumns) {
      setMenuLabel(contextMenuMergeColumnsButtonElem, previewMergeLabel || 'Merge Columns');
      contextMenuMergeColumnsButtonElem.style.display = 'initial';
    }
    if (enableAddTable) contextMenuAddLayoutTableButtonElem.style.display = 'initial';
    if (enableSplit) {
      setMenuLabel(contextMenuSplitColumnButtonElem, splitColumnLabel);
      contextMenuSplitColumnButtonElem.disabled = splitColumnDisabled;
      contextMenuSplitColumnButtonElem.style.display = 'initial';
    }
    if (enableSplitRow) {
      setMenuLabel(contextMenuSplitRowButtonElem, splitRowLabel);
      contextMenuSplitRowButtonElem.style.display = 'initial';
    }
    if (enableMergeRows) {
      setMenuLabel(contextMenuMergeRowsButtonElem, mergeRowsLabel);
      contextMenuMergeRowsButtonElem.style.display = 'initial';
    }
    if (enableMergeRowAbove) contextMenuMergeRowAboveButtonElem.style.display = 'initial';
    if (enableMergeRowBelow) contextMenuMergeRowBelowButtonElem.style.display = 'initial';
    if (enableHeaderRow) {
      setMenuToggled(contextMenuHeaderRowButtonElem, headerRowOn);
      contextMenuHeaderRowButtonElem.style.display = 'initial';
    }
    if (enableCaptureLines) {
      const allLine = viewer.CanvasSelection.getUiDataColumns().every((x) => x.layoutBox.inclusionLevel === 'line');
      setMenuToggled(contextMenuCaptureLinesButtonElem, allLine);
      contextMenuCaptureLinesButtonElem.style.display = 'initial';
    }
    if (enableDeleteRegion) contextMenuDeleteLayoutRegionButtonElem.style.display = 'initial';
    if (enableDeleteTable) contextMenuDeleteLayoutTableButtonElem.style.display = 'initial';
    if (enableCopyTableContents) contextMenuCopyLayoutTableContentsButtonElem.style.display = 'initial';
    if (enableMergeTables) contextMenuMergeTablesButtonElem.style.display = 'initial';
    if (linkTargetTable) {
      setMenuLabel(contextMenuLinkTablesButtonElem, `Link Tables (pages ${linkTargetTable.page.n}\u2013${linkTargetTable.page.n + 1})`);
      contextMenuLinkTablesButtonElem.style.display = 'initial';
    }
    if (unlinkTargetTable) {
      setMenuLabel(contextMenuUnlinkTablesButtonElem, `Unlink at Page Break (pages ${unlinkTargetTable.page.n}–${unlinkTargetTable.page.n + 1})`);
      contextMenuUnlinkTablesButtonElem.style.display = 'initial';
    }
    if (enableSplitTable) contextMenuSplitTableButtonElem.style.display = 'initial';
    if (enableDeleteHighlight) {
      const targetKind = contextMenuMarkupSlot === 'line'
        ? (/** @type {UiOcrWord} */ (targetObj).markupType === 'strikeout' ? 'Strikethrough' : 'Underline')
        : 'Highlight';
      setMenuLabel(contextMenuDeleteHighlightButtonElem, `Delete ${targetKind}`);
      contextMenuDeleteHighlightButtonElem.style.display = 'initial';
    }

    showMenuForEvent(viewer, event, targetObj);
  } catch (e) {
    _menuViewer = null;
    throw e;
  }
};

/**
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {MouseEvent} event
 * @param {?Object} targetObj
 */
const showMenuForEvent = (viewer, event, targetObj) => {
  let pendingSep = null;
  let anyVisibleBefore = false;
  for (const child of menuNode.children) {
    if (child.classList.contains('scribe-cm-sep')) {
      pendingSep = /** @type {HTMLElement} */ (child);
      continue;
    }
    const groupVisible = [...child.children].some((btn) => /** @type {HTMLElement} */ (btn).style.display !== 'none');
    if (pendingSep) {
      pendingSep.style.display = groupVisible && anyVisibleBefore ? '' : 'none';
      pendingSep = null;
    }
    anyVisibleBefore = anyVisibleBefore || groupVisible;
  }

  // Removing unset tokens keeps a previously shown viewer's values from lingering on the shared menu node.
  const tokenStyles = getComputedStyle(viewer.scrollContainer);
  for (const token of CONTEXT_MENU_TOKENS) {
    const value = tokenStyles.getPropertyValue(token);
    if (value) menuNode.style.setProperty(token, value);
    else menuNode.style.removeProperty(token);
  }

  event.preventDefault();

  clearInkEdge();
  if (targetObj instanceof UiOcrWord && (targetObj.highlightColor || targetObj.markupType)) {
    const groupId = contextMenuMarkupSlot === 'line' ? targetObj.markupGroupId : targetObj.highlightGroupId;
    const rectElem = contextMenuMarkupSlot === 'line' ? targetObj.markupRectElem : targetObj.highlightRectElem;
    /** @type {SVGPathElement[]} */
    let bands = [];
    if (groupId) {
      for (const map of viewer._highlightRectsByGroup) {
        const arr = map && map.get(groupId);
        if (arr) bands.push(...arr);
      }
    } else if (rectElem) {
      bands = [rectElem];
    }
    inkEdgeElems = createInkEdges(bands);
  }

  // No paint happens between the display flip and the final position (same task), so the menu never flashes.
  menuNode.style.display = 'initial';
  const { width: menuW, height: menuH } = menuNode.getBoundingClientRect();
  menuNode.style.top = `${Math.max(4, Math.min(event.clientY + 4, window.innerHeight - menuH - 4))}px`;
  menuNode.style.left = `${Math.max(4, Math.min(event.clientX + 4, window.innerWidth - menuW - 4))}px`;
  menuViewer = viewer;
  viewer._editTextMenuShown?.(menuNode.getBoundingClientRect());

  // Capture phase is required for scroll because the viewer's inner scroll container's scroll event does not bubble to document.
  dismissListenersActive = true;
  document.addEventListener('pointerdown', onMenuDismissPointerDown, CAPTURE);
  document.addEventListener('scroll', onMenuDismiss, CAPTURE_PASSIVE);
  document.addEventListener('wheel', onMenuDismiss, CAPTURE_PASSIVE);
  document.addEventListener('keydown', onMenuDismissKeyDown, CAPTURE);
  window.addEventListener('resize', onMenuDismiss);
  window.addEventListener('blur', onMenuDismiss);
};

/**
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Array<UiOcrWord>} words
 */
function selectWords(viewer, words) {
  viewer.CanvasSelection.addWords(words);

  const selectedWords = viewer.CanvasSelection.getUiWords();

  if (selectedWords.length > 1) {
    selectedWords.forEach((shape) => (shape.select()));
  } else if (selectedWords.length === 1) {
    UiOcrWord.addControls(selectedWords[0]);
    selectedWords[0].select();
    UiOcrWord.updateUI();
  }
}

/**
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Object} box
 * @param {number} box.width
 * @param {number} box.height
 * @param {number} box.x
 * @param {number} box.y
 */
export function selectLayoutBoxesArea(viewer, box) {
  const shapes = [...viewer.getUiDataColumns(), ...viewer.getUiRegions()];
  const layoutBoxes = shapes.filter((shape) => rectsOverlap(box, shape.getClientRect()));

  // Activating a table re-renders it and the table active before it, which replaces the column objects of both and deselects them.
  const columns = layoutBoxes.filter((shape) => shape instanceof UiDataColumn);
  if (columns.length > 0 && columns[0].layoutBox.table.id !== viewer.state.activeTableId) {
    const ids = [...viewer.CanvasSelection.getUiLayoutBoxes(), ...layoutBoxes].map((shape) => shape.layoutBox.id);
    setActiveTable(viewer, columns[0].layoutBox.table.id);
    viewer.CanvasSelection.selectLayoutBoxesById(ids);
    viewer.layoutTablesEdited(columns[0].layoutBox.table.page.n);
    return;
  }

  viewer.CanvasSelection.selectLayoutBoxes(layoutBoxes);
}

export const mouseupFunc2 = (viewer, event) => {
  viewer.interactionCallback(event);

  viewer.stopDragPinch(event);

  const marqueeShown = viewer.selectingRectangle.style.display !== 'none';
  const marquee = marqueeBox(viewer);
  // Read whether a marquee was drawn, then hide it here. The `pointerup` caller leaves it visible for this read,
  // so hiding it any earlier would force the single-word click path below for every selection.
  viewer.selectingRectangle.style.display = 'none';

  // Keep this guard above `hideContextMenu()` because macOS and Linux fire `contextmenu` on press.
  if (event.button === 2 || viewer._controlClick) return;

  hideContextMenu();

  const targetObj = eventTargetObj(event);
  // Pressing and releasing on the same column fires `UiDataColumn`'s click handler, so let it handle selection.
  if (viewer.mode === 'select' && viewer.state.layoutMode && targetObj instanceof UiDataColumn && targetObj.el === viewer._mouseDownTarget) {
    viewer.destroyControls(!(event.ctrlKey || event.metaKey || event.shiftKey));
    return;
  }

  // The click slop is 5 screen pixels, converted to the content space the marquee is measured in.
  const slop = 5 / viewer.zoomLevel;
  if (!marqueeShown || (marquee.width < slop && marquee.height < slop)) {
    const ptr = viewer.clientToContent(event.clientX, event.clientY);
    const box = {
      x: ptr.x, y: ptr.y, width: 1, height: 1,
    };
    if (viewer.mode === 'select' && !viewer.state.layoutMode) {
      viewer.destroyControls(!(event.ctrlKey || event.metaKey));
      const word = viewer.wordAt(event.clientX, event.clientY);
      selectWords(viewer, word ? [word] : []);
      UiOcrWord.updateUI();
      updateHighlightGroupOutline(viewer);
    } else if (viewer.mode === 'select' && viewer.state.layoutMode) {
      viewer.destroyControls(!(event.ctrlKey || event.metaKey));
      selectLayoutBoxesArea(viewer, box);
      UiLayout.updateUI();
    }
    return;
  }

  if (viewer.mode === 'select' && !viewer.state.layoutMode) {
    viewer.destroyControls(!(event.ctrlKey || event.metaKey));
    /** @type {Array<UiOcrWord>} */
    const words = viewer.getUiWords();
    // A hidden word keeps its interactive box, but its client rectangle is empty.
    selectWords(viewer, words.filter((word) => rectsOverlap(marquee, word.getInteractiveRect()) && word.getClientRect().width > 0));
    UiOcrWord.updateUI();
    updateHighlightGroupOutline(viewer);
  } else if (viewer.mode === 'select' && viewer.state.layoutMode) {
    viewer.destroyControls(!(event.ctrlKey || event.metaKey));
    selectLayoutBoxesArea(viewer, marquee);
    UiLayout.updateUI();
  } else if (['addWord', 'recognizeWord', 'recognizeArea', 'printCoords', 'addLayoutBoxOrder', 'addLayoutBoxExclude', 'addLayoutBoxImage', 'addLayoutBoxDataTable'].includes(viewer.mode)) {
    const { n, box } = viewer.calcSelectionImageCoords();

    if (viewer.mode === 'addWord') {
      addWordManual(viewer, n, box);
    } else if (viewer.mode === 'recognizeWord') {
      recognizeArea(viewer, n, box, true).catch((err) => console.error('recognizeArea failed:', err));
    } else if (viewer.mode === 'recognizeArea') {
      recognizeArea(viewer, n, box, false).catch((err) => console.error('recognizeArea failed:', err));
    } else if (viewer.mode === 'printCoords') {
      const debugCoords = {
        left: box.left,
        top: box.top,
        right: box.left + box.width,
        bottom: box.top + box.height,
        topInv: viewer.doc.pageMetrics[n].dims.height - box.top,
        bottomInv: viewer.doc.pageMetrics[n].dims.height - (box.top + box.height),
      };
      console.log(debugCoords);
    } else if (viewer.mode === 'addLayoutBoxOrder') {
      addLayoutBox(viewer, n, box, 'order');
    } else if (viewer.mode === 'addLayoutBoxExclude') {
      addLayoutBox(viewer, n, box, 'exclude');
    } else if (viewer.mode === 'addLayoutBoxImage') {
      addLayoutBox(viewer, n, box, 'image');
    } else if (viewer.mode === 'addLayoutBoxDataTable') {
      addLayoutDataTable(viewer, n, box);
    }
  }
};
