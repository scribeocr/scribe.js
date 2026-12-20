import ocr from './objects/ocrObjects.js';
import {
  LayoutDataColumn, LayoutDataTable, LayoutDataTablePage, layoutBoxIncludes, calcTableBbox,
} from './objects/layoutObjects.js';

/**
 *
 * @param {OcrPage} pageObj
 * @param {import('./objects/layoutObjects.js').LayoutDataTablePage} layoutObj
 * @returns
 */
export function extractTableContent(pageObj, layoutObj) {
  /** @type {Object<string, ReturnType<extractSingleTableContent>>} */
  const tableWordObj = {};

  if (!layoutObj?.tables || Object.keys(layoutObj.tables).length === 0) return tableWordObj;

  for (const [key, value] of Object.entries(layoutObj.tables)) {
    tableWordObj[key] = extractSingleTableContent(pageObj, Object.values(value.boxes), value.rowBounds);
  }

  return tableWordObj;
}

/**
 * Group words into the visual lines they sit on, top to bottom, with each line's words left to right.
 * Two words share a line when their vertical extents overlap by more than half the shorter one.
 * That keeps the two lines of a wrapped cell apart, and keeps the words of one line together even when they came from different OCR lines.
 * @param {Array<OcrWord>} words
 * @returns {Array<Array<OcrWord>>}
 */
export function clusterWordsByLine(words) {
  const sorted = words.slice().sort((a, b) => (a.bbox.top + a.bbox.bottom) - (b.bbox.top + b.bbox.bottom));
  /** @type {Array<{top: number, bottom: number, words: Array<OcrWord>}>} */
  const lines = [];
  for (const word of sorted) {
    const line = lines[lines.length - 1];
    if (line) {
      const overlap = Math.min(line.bottom, word.bbox.bottom) - Math.max(line.top, word.bbox.top);
      if (overlap > 0.5 * Math.min(word.bbox.bottom - word.bbox.top, line.bottom - line.top)) {
        line.words.push(word);
        line.top = Math.min(line.top, word.bbox.top);
        line.bottom = Math.max(line.bottom, word.bbox.bottom);
        continue;
      }
    }
    lines.push({ top: word.bbox.top, bottom: word.bbox.bottom, words: [word] });
  }
  return lines.map((line) => line.words.sort((a, b) => a.bbox.left - b.bbox.left));
}

/**
 * The gaps between a row's text lines, where a row split can land.
 * @param {Array<OcrWord>} words - The row's words, across every column.
 * @returns {Array<{y: number, top: number, bottom: number}>} Per gap: its midpoint `y`, the bottom of the line above (`top`) and the top of the line below (`bottom`).
 */
export function tableRowTextGaps(words) {
  const lines = clusterWordsByLine(words);
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    const above = Math.max(...lines[i - 1].map((w) => w.bbox.bottom));
    const below = Math.min(...lines[i].map((w) => w.bbox.top));
    gaps.push({ y: Math.round((above + below) / 2), top: above, bottom: below });
  }
  return gaps;
}

// TODO: This currently creates junk rows with only punctuation, as those bounding boxes are so small they often do not overlap with other lines.
/**
 * Extracts words from a page that are within the bounding boxes of the table, organized into arrays of rows and columns.
 * The output is in the form of a 3D array, where the first dimension is the row, the second dimension is the column, and the third dimension is the word.
 * @param {OcrPage} pageObj
 * @param {Array<import('./objects/layoutObjects.js').LayoutBoxBase>} boxes
 * @param {?Array<number>} [rowBounds=null] - Bottom y-coordinate of each row. When provided, used for row assignment instead of spatial derivation.
 * @param {{maxRows?: number}} [opts] - `maxRows` limits the result to that many leading rows of a full extraction.
 * @returns {{rowWordArr: Array<Array<Array<OcrWord>>>, rowBottomArr: Array<number>}} The words by row and column, and each row's bottom, which can be passed back as `rowBounds`.
 */
export function extractSingleTableContent(pageObj, boxes, rowBounds = null, opts = {}) {
  const maxRows = opts.maxRows ?? Infinity;
  /** @type {Array<OcrWord>} */
  const wordArr = [];
  /** @type {Array<bbox>} */
  const boxArr = [];
  /** @type {Array<number>} */
  const wordPriorityArr = [];

  // Sort boxes by left bound.
  const boxesArr = Object.values(boxes).sort((a, b) => a.coords.left - b.coords.left);

  const tableBox = {
    left: boxesArr[0].coords.left,
    top: boxesArr[0].coords.top,
    right: boxesArr[boxesArr.length - 1].coords.right,
    bottom: boxesArr[boxesArr.length - 1].coords.bottom,
  };

  // Unlike when exporting to text, anything not in a rectangle is excluded by default
  // priorityArr.fill(boxesArr.length+1);

  // Matches the 0.05-degree no-op threshold in ocr.rotateLine.
  // Nothing below mutates a line or its words, so unrotated pages skip cloning.
  const unrotated = Math.abs(pageObj.angle) <= 0.05;
  const outsideTable = (/** @type {bbox} */ b) => b.left > tableBox.right || b.right < tableBox.left || b.top > tableBox.bottom || b.bottom < tableBox.top;

  const lastWantedBottom = rowBounds && maxRows < rowBounds.length ? rowBounds[maxRows - 1] : Infinity;
  for (let i = 0; i < pageObj.lines.length; i++) {
    if (unrotated && outsideTable(pageObj.lines[i].bbox)) continue;
    if (unrotated && pageObj.lines[i].bbox.top > lastWantedBottom) continue;
    let lineObj = pageObj.lines[i];
    if (!unrotated) {
      lineObj = ocr.cloneLine(lineObj);
      ocr.rotateLine(lineObj, pageObj.angle * -1, pageObj.dims);
    }

    // Skip lines that are entirely outside the table
    if (outsideTable(lineObj.bbox)) continue;

    // First, check for overlap with line-level boxes.
    let boxFoundLine = false;
    // It is possible for a single line to match the inclusion criteria for multiple boxes.
    // Only the first (leftmost) match is used.
    for (let j = 0; j < boxesArr.length; j++) {
      const obj = boxesArr[j];

      if (obj.inclusionLevel !== 'line') continue;

      if (layoutBoxIncludes(lineObj.bbox, obj)) {
        for (let k = 0; k < lineObj.words.length; k++) {
          const wordObj = lineObj.words[k];
          wordArr.push(wordObj);
          boxArr.push(lineObj.bbox);
          wordPriorityArr.push(j);
        }
        boxFoundLine = true;
        break;
      }
    }

    if (boxFoundLine) continue;

    // Second, check for overlap on the word-level boxes.
    for (const wordObj of lineObj.words) {
      let boxFoundWord = false;
      for (let j = 0; j < boxesArr.length; j++) {
        const obj = boxesArr[j];

        if (obj.inclusionLevel !== 'word') continue;

        if (layoutBoxIncludes(wordObj.bbox, obj)) {
          wordArr.push(wordObj);
          boxArr.push(wordObj.bbox);
          wordPriorityArr.push(j);
          boxFoundWord = true;
          break;
        }
      }

      if (boxFoundWord) continue;

      // It is possible for a word that is 100% within the table to not be included in any columns if the user sets particular inclusion rules.
      // To prevent this, any word that is unassigned with the user-specified inclusion rules is assigned using the word-level+majority rule.
      for (let j = 0; j < boxesArr.length; j++) {
        const obj = boxesArr[j];

        if (layoutBoxIncludes(wordObj.bbox, obj, 'majority')) {
          wordArr.push(wordObj);
          boxArr.push(wordObj.bbox);
          wordPriorityArr.push(j);
          break;
        }
      }
    }
  }

  // Split lines into separate arrays for each column
  // let lastCol = -1;
  /** @type {Array<Array<{word: OcrWord, box: bbox}>>} */
  const colArr = boxesArr.map(() => []);
  for (let j = 0; j < wordPriorityArr.length; j++) colArr[wordPriorityArr[j]].push({ word: wordArr[j], box: boxArr[j] });

  // For each array, sort all words by lower bound.
  // The following steps assume that the words are ordered.
  colArr.forEach((x) => x.sort((a, b) => a.box.bottom - b.box.bottom));

  // Create rows
  /** @type {Array<Array<Array<OcrWord>>>} */
  const rowWordArr = [];

  /** @type {Array<number>} */
  const rowBottomArr = [];

  if (rowBounds) {
    for (let r = 0; r < rowBounds.length && r < maxRows; r++) {
      /** @type {Array<Array<OcrWord>>} */
      const colWordArr = [];
      for (let i = 0; i < colArr.length; i++) {
        colWordArr[i] = [];
      }
      // Words are assigned by their vertical center, which holds for both conventions `rowBounds` can carry: true row edges from drawn lines or bands, and text bottoms from vendor imports.
      // Testing a word's bottom against the bound instead breaks on true edges, pushing a top-aligned word in a tall row up into the row above.
      const rowTop = r === 0 ? -Infinity : rowBounds[r - 1];
      const rowBot = r + 1 < rowBounds.length ? rowBounds[r] : Infinity;
      for (let i = 0; i < colArr.length; i++) {
        for (const entry of colArr[i]) {
          const yC = (entry.box.top + entry.box.bottom) / 2;
          if (yC > rowTop && yC <= rowBot) {
            colWordArr[i].push(entry.word);
          }
        }
      }
      rowWordArr.push(colWordArr);
      rowBottomArr.push(rowBounds[r]);
    }
  } else {
    // Derive rows spatially.
    const indexArr = Array(colArr.length);
    indexArr.fill(0);
    const lengthArr = colArr.map((x) => x.length);

    // To split lines into cells, the highest line on the page (that has not already been assigned to a cell) is identified,
    // and establishes the vertical bounds of a new row.
    // Next, the first unassigned line in each column is checked for whether it belongs in the new row.
    // This is necessary as a "line" in HOCR does not necessarily correspond to a visual line--
    // multiple HOCR "lines" may have the same visual baseline so belong in the same cell.
    let centerMaxAbove = -Infinity;
    while (rowWordArr.length < maxRows && !indexArr.every((x, index) => x === lengthArr[index])) {
      // The opening word skips the center test, which a zero-height box fails, so every pass advances.
      let openCol = -1;
      for (let i = 0; i < colArr.length; i++) {
        if (indexArr[i] < lengthArr[i] && (openCol < 0 || colArr[i][indexArr[i]].box.bottom < colArr[openCol][indexArr[openCol]].box.bottom)) openCol = i;
      }
      const openBox = colArr[openCol][indexArr[openCol]].box;
      const openBottom = openBox.bottom;

      /** @type {Array<Array<OcrWord>>} */
      const colWordArr = colArr.map(() => []);
      colWordArr[openCol].push(colArr[openCol][indexArr[openCol]].word);
      indexArr[openCol]++;
      let rowBottom = openBottom;
      let centerMin = (openBox.top + openBox.bottom) / 2;
      let centerMax = centerMin;

      for (let i = 0; i < indexArr.length; i++) {
        for (let j = indexArr[i]; j < colArr[i].length; j++) {
          const { box } = colArr[i][j];
          const yC = (box.top + box.bottom) / 2;
          if (yC >= openBottom) break;
          colWordArr[i].push(colArr[i][j].word);
          if (box.bottom > rowBottom) rowBottom = box.bottom;
          if (yC < centerMin) centerMin = yC;
          if (yC > centerMax) centerMax = yC;
          indexArr[i]++;
        }
      }

      // Passing `rowBottomArr` back as `rowBounds` assigns words by vertical center.
      // Pull the previous row's bottom above `centerMin` when staggered text extends past this row's centers so row membership stays unchanged.
      const above = rowBottomArr.length - 1;
      if (above >= 0 && centerMin <= rowBottomArr[above] && centerMaxAbove < centerMin) {
        const mid = (centerMaxAbove + centerMin) / 2;
        const rounded = Math.round(mid);
        rowBottomArr[above] = rounded >= centerMaxAbove && rounded < centerMin ? rounded : mid;
      }
      centerMaxAbove = centerMax;

      rowWordArr.push(colWordArr);
      rowBottomArr.push(rowBottom);
    }
  }

  // Cells read as printed: the top line first, left to right within each line.
  for (const row of rowWordArr) {
    for (let c = 0; c < row.length; c++) if (row[c].length > 1) row[c] = clusterWordsByLine(row[c]).flat();
  }

  return { rowWordArr, rowBottomArr };
}

/**
 * Convert pre-structured cell text into spatial layout data by matching
 * each cell's text against OCR words on the page.
 *
 * @param {Array<Array<string>>} rows - 2D array of cell text [row][column].
 * @param {OcrPage} ocrPage
 * @param {LayoutDataTable} table - The table to populate with boxes and rowBounds.
 */
function convertRowsToLayout(rows, ocrPage, table) {
  if (!rows || rows.length === 0 || !ocrPage) return;

  const numCols = Math.max(...rows.map((r) => r.length));

  const colLeft = Array(numCols).fill(Infinity);
  const colRight = Array(numCols).fill(-Infinity);
  const rowBottom = Array(rows.length).fill(-Infinity);
  let tableTop = Infinity;

  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      const cellText = rows[r][c];
      if (!cellText) continue;

      const matchedWords = ocr.getMatchingWords(cellText, ocrPage);
      for (const word of matchedWords) {
        if (word.bbox.left < colLeft[c]) colLeft[c] = word.bbox.left;
        if (word.bbox.right > colRight[c]) colRight[c] = word.bbox.right;
        if (word.bbox.bottom > rowBottom[r]) rowBottom[r] = word.bbox.bottom;
        if (word.bbox.top < tableTop) tableTop = word.bbox.top;
      }
    }
  }

  const tableBottom = Math.max(...rowBottom.filter((v) => v > -Infinity));
  if (tableTop === Infinity) tableTop = 0;

  // Fill gaps: expand column bounds so there's no empty space between columns.
  for (let c = 0; c < numCols - 1; c++) {
    if (colRight[c] < Infinity && colLeft[c + 1] < Infinity) {
      const mid = Math.round((colRight[c] + colLeft[c + 1]) / 2);
      colRight[c] = mid;
      colLeft[c + 1] = mid;
    }
  }

  for (let c = 0; c < numCols; c++) {
    if (colLeft[c] === Infinity) continue;
    table.boxes.push(new LayoutDataColumn({
      left: Math.round(colLeft[c]),
      top: Math.round(tableTop),
      right: Math.round(colRight[c]),
      bottom: Math.round(tableBottom),
    }, table));
  }

  table.rowBounds = rowBottom.map((v) => (v > -Infinity ? Math.round(v) : 0));
}

/**
 * Create table layout from cell text by matching against OCR words on the page.
 *
 * @param {number} pageNum - Page index (0-based).
 * @param {Array<{rows: Array<Array<string>>}>} tables
 * @param {OcrPage} ocrPage
 */
export function createTablesFromText(pageNum, tables, ocrPage) {
  const tablesPage = new LayoutDataTablePage(pageNum);
  for (const spec of tables) {
    const table = new LayoutDataTable(tablesPage);
    convertRowsToLayout(spec.rows, ocrPage, table);
    tablesPage.tables.push(table);
  }
  return tablesPage;
}

/**
 * A table cell carrying per-run formatting alongside its plain text.
 * The runs concatenate exactly to `text`, with each inter-word space appended to the preceding run.
 * @typedef {{text: string, runs: Array<{text: string, style: Style}>}} TableCellRich
 */

/**
 * Extract text content from tables on a page as rows of cell strings.
 *
 * @param {OcrPage} ocrPage
 * @param {import('./objects/layoutObjects.js').LayoutDataTablePage} layoutPage
 * @param {Object} [opts]
 * @param {boolean} [opts.cellFormats=false] - Return rich `TableCellRich` cells carrying word formatting instead of plain strings.
 * @param {number} [opts.maxRows] - Return only this many rows from the top of each table.
 */
export function extractTextFromTables(ocrPage, layoutPage, opts = {}) {
  if (!layoutPage?.tables?.length) return [];
  if (!ocrPage) return [];

  return layoutPage.tables.map((table) => {
    const result = extractSingleTableContent(ocrPage, Object.values(table.boxes), table.rowBounds, { maxRows: opts.maxRows });
    const rows = result.rowWordArr.map((row) => row.map((col) => {
      if (!col || col.length === 0) return opts.cellFormats ? { text: '', runs: [] } : '';
      const text = col.map((w) => w.text).join(' ');
      if (!opts.cellFormats) return text;
      /** @type {Array<{text: string, style: Style}>} */
      const runs = [];
      for (let wi = 0; wi < col.length; wi++) {
        const word = col[wi];
        const segments = ocr.getWordStyleSegments(word) || [{ start: 0, end: word.text.length, style: word.style }];
        for (let si = 0; si < segments.length; si++) {
          const seg = segments[si];
          const segText = word.text.slice(seg.start, seg.end);
          const sep = wi > 0 && si === 0 ? ' ' : '';
          const prev = runs[runs.length - 1];
          // smallCaps is left out of this list because no export consumes it, and words often carry a style run that differs on it alone.
          const same = prev
            && prev.style.bold === seg.style.bold && prev.style.italic === seg.style.italic
            && prev.style.underline === seg.style.underline && prev.style.sup === seg.style.sup
            && prev.style.font === seg.style.font && prev.style.size === seg.style.size
            && prev.style.color === seg.style.color;
          if (same) {
            prev.text += sep + segText;
          } else {
            if (prev && sep) prev.text += sep;
            runs.push({ text: segText, style: seg.style });
          }
        }
      }
      return { text, runs };
    }));
    return { id: table.id, rows };
  });
}

/**
 * Group the document's tables into chains of `continuesPrev` fragments, in document order.
 * An unchained table is a chain of one.
 * @param {Array<import('./objects/layoutObjects.js').LayoutDataTablePage>} layoutPageArr
 * @returns {Array<Array<{table: LayoutDataTable, n: number}>>}
 */
export function tableChains(layoutPageArr) {
  /** @type {Array<{table: LayoutDataTable, n: number}>} */
  const ordered = [];
  for (const page of layoutPageArr) {
    if (!page?.tables?.length) continue;
    const entries = page.tables.map((table) => ({ table, n: page.n }));
    entries.sort((a, b) => calcTableBbox(a.table).top - calcTableBbox(b.table).top);
    ordered.push(...entries);
  }
  /** @type {Array<Array<{table: LayoutDataTable, n: number}>>} */
  const chains = [];
  for (const entry of ordered) {
    if (entry.table.continuesPrev && chains.length > 0) chains[chains.length - 1].push(entry);
    else chains.push([entry]);
  }
  return chains;
}

/**
 * Display name for a chain, used as its export sheet name.
 * The head fragment's own title when present, else "Page N Table M" or "Pages A-B Table M", numbering the head by its position down its page.
 * @param {Array<import('./objects/layoutObjects.js').LayoutDataTablePage>} layoutPageArr
 * @param {Array<{table: LayoutDataTable, n: number}>} chain
 */
export function tableChainName(layoutPageArr, chain) {
  const head = chain[0];
  if (head.table.title?.text) return head.table.title.text;
  const pageTables = layoutPageArr[head.n].tables.slice().sort((a, b) => calcTableBbox(a).top - calcTableBbox(b).top);
  const m = pageTables.indexOf(head.table) + 1;
  const last = chain[chain.length - 1].n;
  return chain.length > 1 ? `Pages ${head.n + 1}–${last + 1} Table ${m}` : `Page ${head.n + 1} Table ${m}`;
}

/**
 * Extract every logical table of the document, each `continuesPrev` chain stitched into one row list.
 * A continuation fragment's first row is dropped when its text exactly matches the chain head's first row.
 * `headerRows` is the head table's detected header-row count (`null` falls back to 1), clamped to the head fragment's rows.
 * @param {Array<OcrPage>} ocrPageArr
 * @param {Array<import('./objects/layoutObjects.js').LayoutDataTablePage>} layoutPageArr
 * @param {Object} [opts] - Passed through to `extractTextFromTables` (e.g. `cellFormats`).
 * @returns {Array<{fragments: Array<{table: LayoutDataTable, n: number, rows: Array<Array<string|TableCellRich>>, headerDeduped: boolean}>,
 *   rows: Array<Array<string|TableCellRich>>, headerRows: number}>}
 */
export function extractDocTableChains(ocrPageArr, layoutPageArr, opts = {}) {
  const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const rowText = (row) => row.map((c) => (typeof c === 'string' ? c : c.text)).join(' ');
  return tableChains(layoutPageArr).map((chain) => {
    /** @type {?string} */
    let headerRow = null;
    const fragments = chain.map(({ table, n }, fi) => {
      let rows = extractTextFromTables(ocrPageArr[n], /** @type {any} */ ({ tables: [table] }), opts)[0]?.rows || [];
      if (fi === 0) headerRow = rows.length ? norm(rowText(rows[0])) : null;
      let headerDeduped = false;
      if (fi > 0 && headerRow && headerRow.length >= 6 && rows.length && norm(rowText(rows[0])) === headerRow) {
        rows = rows.slice(1);
        headerDeduped = true;
      }
      return {
        table, n, rows, headerDeduped,
      };
    });
    const headerRows = Math.max(0, Math.min(chain[0].table.headerRows ?? 1, fragments[0].rows.length));
    return { fragments, rows: fragments.flatMap((f) => f.rows), headerRows };
  });
}
