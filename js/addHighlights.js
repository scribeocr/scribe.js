import ocr, { bboxToPageSpace } from './objects/ocrObjects.js';
import { calcBboxUnion } from './utils/miscUtils.js';
import { calcWordFontSize } from './utils/fontUtils.js';
import { TEXT_ANNOT_ICON_PX } from './pdf/parsePdfAnnots.js';

/** @typedef {import('./containers/scribeDoc.js').ScribeDoc} ScribeDoc */

const GROUP_PREFIX = 'hl-';

export { bboxToPageSpace };

/**
 * Specification for one highlight, underline, or strikeout annotation.
 * @typedef {Object} HighlightSpec
 * @property {number} page - Page index (0-based).
 * @property {number} [startLine] - First line index to highlight (0-based).
 *   If omitted, uses quote-only mode.
 * @property {number} [endLine] - Last line index to highlight (0-based).
 *   If omitted, defaults to startLine.
 * @property {string} [text] - Quote text to highlight.
 *   In line mode, narrows the first and last lines to the matching words.
 *   In quote-only mode (no startLine or endLine), searches the entire page for this text.
 *   Quote-only matching ignores case, accents, ligatures, guillemets, and typographic punctuation.
 *   It also expands ß, œ, and æ to "ss", "oe", and "ae".
 *   In line mode, trimming tries matching with accents on each boundary line first and falls back to accent-insensitive matching only when that line has no match.
 * @property {'highlight'|'underline'|'strikeout'} [markup='highlight'] - Markup kind: a /Highlight fill, /Underline, or /StrikeOut line.
 * @property {string} [color='#ffff00'] - Hex color for the highlight.
 * @property {number} [opacity=0.4] - Opacity (0 to 1).
 *   Underline and strikeout default to 1.
 * @property {string} [comment] - Comment text for the annotation.
 */

/**
 * Add highlight annotations to the current document using page:line references
 * or page-level quote matching.
 *
 * Two modes:
 * - **Line mode** (`startLine`/`endLine` provided): highlights the specified line range.
 *   If `text` is also provided, narrows the first and last lines to the matching words.
 * - **Quote-only mode** (only `page` + `text`): searches the entire page for the quote
 *   and highlights the matching words.
 *
 * Each highlight is added as one annotation that holds its own quads.
 *
 * @param {ScribeDoc} doc
 * @param {Array<HighlightSpec>} highlights
 * @returns {{
 *   highlightsApplied: number,
 *   totalLinesHighlighted: number,
 *   groups: Array<{ page: number, groupId: string, bbox: bbox }>,
 * }}
 */
export function addHighlights(doc, highlights) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, highlights.map((h) => h.page));
  // Continue numbering above every existing hl-N group so ids stay unique across calls and across a .scribe restore.
  let groupN = 0;
  for (const pageAnnots of doc.annotations.pages) {
    for (const annot of pageAnnots) {
      const m = /^hl-(\d+)$/.exec(annot.groupId);
      if (m) groupN = Math.max(groupN, Number(m[1]) + 1);
    }
  }
  let highlightsApplied = 0;
  let totalLinesHighlighted = 0;
  /** @type {Array<{ page: number, groupId: string, bbox: bbox }>} */
  const groups = [];

  for (const highlight of highlights) {
    const pageObj = doc.pageStore.readOnlyPage(highlight.page);
    if (!pageObj) continue;

    if (highlight.startLine == null && !highlight.text) {
      throw new Error('Each highlight must specify either startLine or text (or both).');
    }

    const markup = highlight.markup || 'highlight';
    const color = highlight.color || '#ffe93b';
    // Underline/strikeout are thin strokes drawn on the text, not translucent fills behind it.
    const opacity = highlight.opacity ?? (markup === 'highlight' ? 0.4 : 1);
    const groupId = `${GROUP_PREFIX}${groupN++}`;
    const comment = highlight.comment || '';
    /** @type {Array<OcrWord>} */
    const markedWords = [];

    if (highlight.startLine != null) {
      const startLine = highlight.startLine;
      const endLine = highlight.endLine ?? startLine;

      const textWords = highlight.text ? highlight.text.trim().split(/\s+/) : [];
      const startSnippet = textWords.length > 0 ? textWords.slice(0, 3).join(' ') : null;
      const endSnippet = textWords.length > 0 ? textWords.slice(-3).join(' ') : null;
      // Match with accents first and fall back to ignoring accents only on a miss, so trimming does not pick "el" over "él" when both appear on the same line.
      const trimWords = (/** @type {string} */ snippet, /** @type {OcrLine} */ line) => {
        const exact = ocr.getMatchingWordsInLine(snippet, line, { matchAccents: true });
        return exact.length > 0 ? exact : ocr.getMatchingWordsInLine(snippet, line);
      };

      for (let lineIdx = startLine; lineIdx <= endLine; lineIdx++) {
        const line = pageObj.lines[lineIdx];
        if (!line) continue;

        let wordsToHighlight = [...line.words];

        if (lineIdx === startLine && startSnippet) {
          const matchWords = trimWords(startSnippet, line);
          if (matchWords.length > 0) {
            const firstMatchIdx = line.words.indexOf(matchWords[0]);
            if (firstMatchIdx >= 0) {
              wordsToHighlight = line.words.slice(firstMatchIdx);
            }
          }
        }

        if (lineIdx === endLine && endSnippet) {
          const matchWords = trimWords(endSnippet, line);
          if (matchWords.length > 0) {
            const lastMatchIdx = line.words.indexOf(matchWords[matchWords.length - 1]);
            if (lastMatchIdx >= 0) {
              const startIdx = line.words.indexOf(wordsToHighlight[0]);
              wordsToHighlight = line.words.slice(
                startIdx >= 0 ? startIdx : 0,
                lastMatchIdx + 1,
              );
            }
          }
        }

        markedWords.push(...wordsToHighlight);
        totalLinesHighlighted++;
      }
    } else if (highlight.text) {
      const matchIds = new Set(ocr.getDocMatches(highlight.text, [pageObj]).flatMap((match) => match.wordIds));
      const matchWords = ocr.getPageWords(pageObj).filter((word) => matchIds.has(word.id));
      markedWords.push(...matchWords);
      if (matchWords.length > 0) totalLinesHighlighted++;
    }

    const quadCorners = textMarkupQuads(markedWords, doc.fonts);
    if (quadCorners.length > 0) {
      const bbox = quadsOuterBox(quadCorners);
      doc.annotations.pages[highlight.page].push({
        type: markup, bbox, color, opacity, groupId, comment, quadCorners,
      });
      groups.push({ page: highlight.page, groupId, bbox: { ...bbox } });
    }

    highlightsApplied++;
  }

  doc.docHistory.recordAnnots(undoSnap, highlights.length === 1 ? 'Added highlight' : 'Added highlights');
  return { highlightsApplied, totalLinesHighlighted, groups };
}

/**
 * @typedef {Object} FreeTextSpec
 * @property {number} page - Page index (0-based).
 * @property {bbox} bbox - Annotation rectangle in page coordinates
 *   (top-left origin, same frame as OCR words).
 * @property {string} contents - Text shown in the annotation.
 * @property {number} [fontSize=10] - Text size, in the same coordinate frame as bbox.
 * @property {string} [textColor='#000000'] - Hex text color.
 * @property {string} [fillColor] - Hex background color; omitted = transparent.
 * @property {number} [opacity=1] - Opacity (0 to 1).
 */

/**
 * Add FreeText (text label) annotations at fixed page positions.
 *
 * @param {ScribeDoc} doc
 * @param {Array<FreeTextSpec>} annotations
 * @returns {{ annotationsAdded: number }}
 */
export function addFreeText(doc, annotations) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, annotations.map((a) => a.page));
  let annotationsAdded = 0;
  for (const annot of annotations) {
    if (!annot.bbox || typeof annot.contents !== 'string') {
      throw new Error('Each FreeText annotation must specify bbox and contents.');
    }
    if (!doc.annotations.pages[annot.page]) continue;
    doc.annotations.pages[annot.page].push({
      type: 'freetext',
      bbox: {
        left: annot.bbox.left, top: annot.bbox.top, right: annot.bbox.right, bottom: annot.bbox.bottom,
      },
      contents: annot.contents,
      fontSize: annot.fontSize ?? 10,
      textColor: annot.textColor || '#000000',
      fillColor: annot.fillColor,
      opacity: annot.opacity ?? 1,
    });
    annotationsAdded++;
  }
  doc.docHistory.recordAnnots(undoSnap, annotations.length === 1 ? 'Added text box' : 'Added text boxes');
  return { annotationsAdded };
}

/**
 * Remove all highlights previously added by `addHighlights`.
 * @param {ScribeDoc} doc
 */
export function clearHighlights(doc) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, null);
  for (let p = 0; p < doc.annotations.pages.length; p++) {
    doc.annotations.pages[p] = doc.annotations.pages[p]
      .filter((a) => a.type === 'freetext' || !a.groupId?.startsWith(GROUP_PREFIX));
  }
  doc.docHistory.recordAnnots(undoSnap, 'Removed highlights');
}

/** Text-markup annotation type tags sharing the /QuadPoints pipeline. A missing `type` is a legacy highlight. */
export const TEXT_MARKUP_ANNOT_TYPES = new Set(['highlight', 'underline', 'strikeout']);

/**
 * The upright box around a markup's quads.
 * @param {Array<Array<number>>} quadCorners
 * @returns {bbox}
 */
export function quadsOuterBox(quadCorners) {
  const box = {
    left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity,
  };
  for (const q of quadCorners) {
    for (let k = 0; k < 8; k += 2) {
      box.left = Math.min(box.left, q[k]);
      box.right = Math.max(box.right, q[k]);
      box.top = Math.min(box.top, q[k + 1]);
      box.bottom = Math.max(box.bottom, q[k + 1]);
    }
  }
  return box;
}

/**
 * Page-space quads for a text markup over `words`.
 * @param {Array<OcrWord>} words - Words of one page, in any order.
 * @param {import('./containers/fontContainer.js').DocFonts} docFonts
 * @returns {Array<Array<number>>} Eight numbers per quad: top-left, top-right, bottom-left, and bottom-right `(x, y)`.
 */
export function textMarkupQuads(words, docFonts) {
  /** @type {Map<OcrLine, Array<OcrWord>>} */
  const byLine = new Map();
  for (const word of words) {
    if (!word.text) continue;
    const lineWords = byLine.get(word.line);
    if (lineWords) lineWords.push(word);
    else byLine.set(word.line, [word]);
  }

  /** @type {Array<Array<number>>} */
  const quads = [];
  for (const [line, lineWords] of byLine) {
    const inLine = line.words.filter((w) => w.text);
    const slope = line.baseline[0] || 0;
    const norm = Math.hypot(1, slope);
    const baselineAt = (/** @type {number} */ x) => line.bbox.bottom + line.baseline[1] + slope * (x - line.bbox.left);

    const marked = lineWords.map((word) => {
      const size = calcWordFontSize(word, docFonts);
      const own = !!(word.style.sup || word.style.dropcap);
      let up = 0.72 * size;
      let down = 0.12 * size;
      if (own) {
        const font = docFonts.getWordFont(word);
        const ownBaseline = word.bbox.bottom + (word.visualCoords ? 0 : (font.opentype.descender / font.opentype.unitsPerEm) * size);
        const lineBaseline = baselineAt((word.bbox.left + word.bbox.right) / 2);
        up = lineBaseline - (ownBaseline - 0.72 * size);
        down = (ownBaseline + 0.12 * size) - lineBaseline;
      }
      return {
        word, i: inLine.indexOf(word), own, up, down,
      };
    }).sort((a, b) => a.i - b.i);

    const regular = marked.filter((m) => !m.own);
    const lineUp = regular.length > 0 ? Math.max(...regular.map((m) => m.up)) : null;
    const lineDown = regular.length > 0 ? Math.max(...regular.map((m) => m.down)) : null;

    /** @type {Array<{left: number, right: number, up: number, down: number, first: number, last: number}>} */
    const runs = [];
    for (const m of marked) {
      const up = m.own && lineUp !== null ? Math.max(m.up, lineUp) : (m.own ? m.up : /** @type {number} */ (lineUp));
      const down = m.own && lineDown !== null ? Math.max(m.down, lineDown) : (m.own ? m.down : /** @type {number} */ (lineDown));
      const prev = runs[runs.length - 1];
      if (prev && m.i === prev.last + 1 && Math.abs(prev.up - up) < 0.01 && Math.abs(prev.down - down) < 0.01) {
        prev.right = Math.max(prev.right, m.word.bbox.right);
        prev.last = m.i;
      } else {
        let left = m.word.bbox.left;
        if (prev && m.i === prev.last + 1) {
          left = (prev.right + left) / 2;
          prev.right = left;
        }
        runs.push({
          left, right: m.word.bbox.right, up, down, first: m.i, last: m.i,
        });
      }
    }

    const { width, height } = line.page.dims;
    for (const run of runs) {
      const quad = [];
      for (const [x, reach] of [[run.left, run.up], [run.right, run.up], [run.left, -run.down], [run.right, -run.down]]) {
        const lx = x + reach * (slope / norm);
        const ly = baselineAt(x) - reach / norm;
        if (line.orientation === 1) quad.push(width - ly, lx);
        else if (line.orientation === 2) quad.push(width - lx, height - ly);
        else if (line.orientation === 3) quad.push(ly, height - lx);
        else quad.push(lx, ly);
      }
      quads.push(quad.map((v) => Math.round(v * 100) / 100));
    }
  }
  return quads;
}

/**
 * Whether a page point lies inside a text markup.
 * @param {AnnotationHighlight} annot
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function textMarkupContainsPoint(annot, x, y) {
  if (!annot.quadCorners) return x > annot.bbox.left && x < annot.bbox.right && y > annot.bbox.top && y < annot.bbox.bottom;
  return annot.quadCorners.some((q) => {
    const ring = [q[0], q[1], q[2], q[3], q[6], q[7], q[4], q[5]];
    let side = 0;
    for (let k = 0; k < 8; k += 2) {
      const cross = (ring[(k + 2) % 8] - ring[k]) * (y - ring[k + 1]) - (ring[(k + 3) % 8] - ring[k + 1]) * (x - ring[k]);
      if (cross === 0) return false;
      if (side !== 0 && Math.sign(cross) !== side) return false;
      side = Math.sign(cross);
    }
    return true;
  });
}

/**
 * Convert legacy text-markup rows into one `quadCorners` row per markup.
 * @param {Array<Annotation>} rows
 * @param {?OcrPage|undefined} pageWords - Without this or `docFonts`, per-word box rows are left unchanged.
 * @param {?import('./containers/fontContainer.js').DocFonts|undefined} docFonts
 * @returns {Array<Annotation>} `rows` itself when no row is upgraded.
 */
export function upgradeTextMarkupRows(rows, pageWords, docFonts) {
  const page = docFonts ? pageWords : null;
  const older = (/** @type {Annotation} */ a) => (a.type == null || TEXT_MARKUP_ANNOT_TYPES.has(a.type)) && !(/** @type {AnnotationHighlight} */ (a).quadCorners);
  if (!rows.some((a) => older(a) && ('quads' in a || page))) return rows;

  /** @type {Map<string, OcrWord>} */
  const wordByBox = new Map();
  if (page) {
    for (const line of page.lines) {
      for (const word of line.words) {
        if (!word.text) continue;
        // An older row from the viewer holds a word's box in its line's frame, and one from `addHighlights` holds it on the page.
        const onPage = bboxToPageSpace(word.bbox, line.orientation, page.dims);
        for (const b of [word.bbox, onPage]) wordByBox.set(`${b.left},${b.top},${b.right},${b.bottom}`, word);
      }
    }
  }

  /** @type {Array<Annotation>} */
  const out = [];
  /** @type {Map<string, {row: AnnotationHighlight, words: Set<OcrWord>, boxes: Array<Array<number>>}>} */
  const groups = new Map();
  for (const a of rows) {
    if (!older(a)) {
      out.push(a);
      continue;
    }
    const annot = /** @type {AnnotationHighlight & {quads?: Array<bbox>}} */ (a);
    if (annot.quads) {
      const { quads, ...rest } = annot;
      out.push({ ...rest, quadCorners: quads.map((q) => [q.left, q.top, q.right, q.top, q.left, q.bottom, q.right, q.bottom]) });
      continue;
    }
    if (!page) {
      out.push(a);
      continue;
    }
    // Legacy `.scribe` files and caller-built rows can reuse `groupId` across markup types or colors.
    const key = `${annot.type || 'highlight'}|${annot.groupId || ''}|${annot.color}|${annot.opacity}`;
    let group = groups.get(key);
    if (!group) {
      group = { row: { ...annot }, words: new Set(), boxes: [] };
      groups.set(key, group);
      out.push(group.row);
    }
    for (const field of /** @type {const} */ (['comment', 'author', 'createdAt', 'replies'])) {
      if (annot[field] && !group.row[field]) Object.assign(group.row, { [field]: annot[field] });
    }
    const b = annot.bbox;
    const word = wordByBox.get(`${b.left},${b.top},${b.right},${b.bottom}`);
    if (word) group.words.add(word);
    else group.boxes.push([b.left, b.top, b.right, b.top, b.left, b.bottom, b.right, b.bottom]);
  }
  for (const group of groups.values()) {
    group.row.quadCorners = [...textMarkupQuads([...group.words], /** @type {import('./containers/fontContainer.js').DocFonts} */ (docFonts)), ...group.boxes];
    group.row.bbox = quadsOuterBox(group.row.quadCorners);
  }
  return out;
}

/**
 * Snapshot lifted PDF text-markup rows alongside their source object numbers.
 * @param {Array<Annotation>} lifted
 * @returns {Array<{srcRef: number, row: AnnotationHighlight}>}
 */
export function liftedMarkupSources(lifted) {
  /** @type {Array<{srcRef: number, row: AnnotationHighlight}>} */
  const sources = [];
  for (const a of lifted) {
    if (!TEXT_MARKUP_ANNOT_TYPES.has(/** @type {string} */ (a.type))) continue;
    const row = /** @type {AnnotationHighlight} */ (a);
    // The parse names a lifted annotation's group after its page and its object (parsePdfDoc.js).
    // The number is read from there and kept off the row, so a `.scribe` file names no object of the PDF outside its session block.
    const objNum = /^_pdf_p\d+_a(\d+)$/.exec(row.groupId || '');
    if (objNum) sources.push({ srcRef: Number(objNum[1]), row: structuredClone(row) });
  }
  return sources;
}

/**
 * Text-markup rows on a page that still equal what was lifted from its PDF, mapped to source object number.
 * @param {Array<Annotation>} rows
 * @param {?Array<{srcRef: number, row: AnnotationHighlight}>|undefined} sources - The page's entry in `doc.markupSources`.
 * @returns {Map<Annotation, number>}
 */
export function unchangedMarkupSources(rows, sources) {
  /** @type {Map<Annotation, number>} */
  const unchanged = new Map();
  if (!sources || sources.length === 0) return unchanged;
  const taken = new Set();
  for (const row of rows) {
    if (!('groupId' in row)) continue;
    const source = sources.find((s) => s.row.groupId === row.groupId && !taken.has(s));
    if (!source || JSON.stringify(row) !== JSON.stringify(source.row)) continue;
    taken.add(source);
    unchanged.set(row, source.srcRef);
  }
  return unchanged;
}

/**
 * Scale an annotation row's geometry in place.
 * @param {Annotation} row
 * @param {number} sx - Factor across the page.
 * @param {number} sy - Factor down the page.
 */
export function scaleAnnotation(row, sx, sy) {
  if ('bbox' in row && row.bbox) {
    const width = row.bbox.right - row.bbox.left;
    const height = row.bbox.bottom - row.bbox.top;
    row.bbox.left *= sx;
    row.bbox.top *= sy;
    row.bbox.right = row.type === 'text' ? row.bbox.left + width : row.bbox.right * sx;
    row.bbox.bottom = row.type === 'text' ? row.bbox.top + height : row.bbox.bottom * sy;
  }
  if ('quadCorners' in row && row.quadCorners) {
    for (const quad of row.quadCorners) {
      for (let k = 0; k < quad.length; k++) quad[k] *= k % 2 ? sy : sx;
    }
  }
  if ('points' in row) for (let k = 0; k < row.points.length; k++) row.points[k] *= k % 2 ? sy : sx;
  if ('vertices' in row) for (let k = 0; k < row.vertices.length; k++) row.vertices[k] *= k % 2 ? sy : sx;
  if (row.type === 'ink') {
    for (const stroke of row.strokes) {
      for (const point of stroke) {
        point[0] *= sx;
        point[1] *= sy;
      }
    }
    row.width *= sy;
  }
  if ('fontSize' in row) row.fontSize *= sy;
  if ('borderWidth' in row && row.borderWidth) row.borderWidth *= sy;
}

/**
 * Rotate an annotation row's geometry in place around the page center to undo page skew.
 * @param {Annotation} row
 * @param {number} angle - Page skew angle in degrees.
 * @param {dims} dims - Page dimensions in the row's coordinate units.
 */
export function straightenAnnotation(row, angle, dims) {
  const cos = Math.cos(angle * (Math.PI / 180));
  const sin = Math.sin(angle * (Math.PI / 180));
  /** @type {(x: number, y: number) => [number, number]} */
  const turn = (x, y) => {
    const dx = x - dims.width / 2;
    const dy = y - dims.height / 2;
    return [dims.width / 2 + dx * cos + dy * sin, dims.height / 2 - dx * sin + dy * cos];
  };
  /** @type {(flat: Array<number>) => void} */
  const turnFlat = (flat) => {
    for (let k = 0; k < flat.length; k += 2) [flat[k], flat[k + 1]] = turn(flat[k], flat[k + 1]);
  };

  if ('quadCorners' in row && row.quadCorners) {
    row.quadCorners.forEach(turnFlat);
    row.bbox = quadsOuterBox(row.quadCorners);
  } else if (row.type === 'ink') {
    const margin = Math.min(...row.strokes.flat().map((point) => point[0])) - row.bbox.left;
    for (const stroke of row.strokes) stroke.forEach((point, k) => { stroke[k] = turn(point[0], point[1]); });
    const xs = row.strokes.flat().map((point) => point[0]);
    const ys = row.strokes.flat().map((point) => point[1]);
    row.bbox = {
      left: Math.min(...xs) - margin, top: Math.min(...ys) - margin, right: Math.max(...xs) + margin, bottom: Math.max(...ys) + margin,
    };
  } else if ('bbox' in row && row.bbox) {
    const width = row.bbox.right - row.bbox.left;
    const height = row.bbox.bottom - row.bbox.top;
    const anchor = row.type === 'text' ? 0 : 0.5;
    const [x, y] = turn(row.bbox.left + anchor * width, row.bbox.top + anchor * height);
    row.bbox = {
      left: x - anchor * width, top: y - anchor * height, right: x + (1 - anchor) * width, bottom: y + (1 - anchor) * height,
    };
  }
  if ('points' in row) turnFlat(row.points);
  if ('vertices' in row) turnFlat(row.vertices);
}

/** Annotation type tags emitted as vector shapes. */
export const SHAPE_ANNOT_TYPES = new Set(['square', 'circle', 'line', 'polygon', 'polyline']);

/** Annotation types lifted from a source PDF during import. */
export const LIFTED_ANNOT_TYPES = [...TEXT_MARKUP_ANNOT_TYPES, 'freetext', 'text', ...SHAPE_ANNOT_TYPES, 'redact', 'link', 'stamp', 'field'];

/**
 * @typedef {Object} ShapeSpec
 * @property {number} page - Page index (0-based).
 * @property {'square'|'circle'|'line'|'polygon'|'polyline'} type
 * @property {bbox} [bbox] - 'square'/'circle': rect/ellipse bounds in page coords (top-left origin).
 * @property {[number, number, number, number]} [points] - 'line': [x1, y1, x2, y2] in page coords.
 * @property {number[]} [vertices] - 'polygon'/'polyline': flat [x1, y1, ...] in page coords.
 * @property {string} [borderColor='#ff0000']
 * @property {string} [fillColor] - Omitted = outline only.
 * @property {number} [opacity=1]
 * @property {number} [borderWidth=1]
 * @property {string} [comment]
 */

/**
 * Add vector shape annotations at fixed page positions.
 * @param {ScribeDoc} doc
 * @param {Array<ShapeSpec>} shapes
 * @returns {{ shapesAdded: number }}
 */
export function addShapes(doc, shapes) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, shapes.map((s) => s.page));
  let shapesAdded = 0;
  for (const shape of shapes) {
    if (!SHAPE_ANNOT_TYPES.has(shape.type)) {
      throw new Error(`Unknown shape annotation type: ${shape.type}`);
    }
    if ((shape.type === 'square' || shape.type === 'circle') && !shape.bbox) {
      throw new Error(`A '${shape.type}' annotation must specify bbox.`);
    }
    if (shape.type === 'line' && (!shape.points || shape.points.length !== 4)) {
      throw new Error("A 'line' annotation must specify points [x1, y1, x2, y2].");
    }
    if ((shape.type === 'polygon' || shape.type === 'polyline')
      && (!shape.vertices || shape.vertices.length < 4 || shape.vertices.length % 2 !== 0)) {
      throw new Error(`A '${shape.type}' annotation must specify an even-length vertices array.`);
    }
    if (!doc.annotations.pages[shape.page]) continue;

    const style = {
      borderColor: shape.borderColor || '#ff0000',
      fillColor: shape.fillColor,
      opacity: shape.opacity ?? 1,
      borderWidth: shape.borderWidth ?? 1,
      comment: shape.comment,
    };
    if (shape.type === 'line') {
      doc.annotations.pages[shape.page].push({ type: 'line', points: [...shape.points], ...style });
    } else if (shape.type === 'polygon' || shape.type === 'polyline') {
      doc.annotations.pages[shape.page].push({ type: shape.type, vertices: [...shape.vertices], ...style });
    } else {
      doc.annotations.pages[shape.page].push({
        type: shape.type,
        bbox: {
          left: shape.bbox.left, top: shape.bbox.top, right: shape.bbox.right, bottom: shape.bbox.bottom,
        },
        ...style,
      });
    }
    shapesAdded++;
  }
  doc.docHistory.recordAnnots(undoSnap, shapes.length === 1 ? 'Added shape' : 'Added shapes');
  return { shapesAdded };
}

/**
 * Remove all shape annotations added by `addShapes`.
 * @param {ScribeDoc} doc
 */
export function clearShapes(doc) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, null);
  for (let p = 0; p < doc.annotations.pages.length; p++) {
    doc.annotations.pages[p] = doc.annotations.pages[p].filter((a) => !SHAPE_ANNOT_TYPES.has(a.type));
  }
  doc.docHistory.recordAnnots(undoSnap, 'Removed shapes');
}

/**
 * @typedef {Object} TextAnnotSpec
 * @property {number} page - Page index (0-based).
 * @property {number} x - Icon left in page coords (top-left origin).
 * @property {number} y - Icon top in page coords.
 * @property {string} [comment] - Annotation body; '' when omitted.
 * @property {string} [color] - Icon color '#rrggbb'.
 * @property {string} [author]
 * @property {string} [createdAt] - UTC ISO-8601.
 * @property {AnnotationReply[]} [replies] - Reply thread under the comment, oldest first.
 * @property {boolean} [open] - Whether the popup opens by default; false when omitted.
 */

/**
 * Add freestanding /Text annotations at fixed page positions.
 * @param {ScribeDoc} doc
 * @param {Array<TextAnnotSpec>} textAnnots
 * @returns {{ added: number }}
 */
export function addTextAnnots(doc, textAnnots) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, textAnnots.map((t) => t.page));
  let added = 0;
  for (const spec of textAnnots) {
    if (!doc.annotations.pages[spec.page]) continue;
    /** @type {AnnotationText} */
    const annot = {
      type: 'text',
      bbox: {
        left: spec.x, top: spec.y, right: spec.x + TEXT_ANNOT_ICON_PX, bottom: spec.y + TEXT_ANNOT_ICON_PX,
      },
      comment: spec.comment || '',
      open: spec.open ?? false,
    };
    if (spec.color) annot.color = spec.color;
    if (spec.author) annot.author = spec.author;
    if (spec.createdAt) annot.createdAt = spec.createdAt;
    if (spec.replies && spec.replies.length > 0) annot.replies = spec.replies.map((r) => ({ ...r }));
    doc.annotations.pages[spec.page].push(annot);
    added += 1;
  }
  doc.docHistory.recordAnnots(undoSnap, textAnnots.length === 1 ? 'Added note' : 'Added notes');
  return { added };
}

/**
 * Remove all freestanding /Text annotations added by `addTextAnnots`.
 * @param {ScribeDoc} doc
 */
export function clearTextAnnots(doc) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, null);
  for (let p = 0; p < doc.annotations.pages.length; p++) {
    doc.annotations.pages[p] = doc.annotations.pages[p].filter((a) => a.type !== 'text');
  }
  doc.docHistory.recordAnnots(undoSnap, 'Removed notes');
}

/**
 * Specification for one redaction mark.
 * @typedef {Object} RedactionSpec
 * @property {number} page - Page index (0-based).
 * @property {bbox} [bbox] - Region mode: rect to redact, page coords (top-left origin, same frame as OCR words).
 * @property {string} [text] - Quote mode: marks every occurrence of this text on the page.
 *   Matching is whole-word (an occurrence inside a longer word marks that whole word).
 *   Matching ignores case, accents, ligatures, guillemets, and typographic punctuation by default.
 *   It also expands ß, œ, and æ to "ss", "oe", and "ae".
 * @property {boolean} [matchAccents=false] - Quote mode: ignore only case and typographic punctuation, so "Pena" does not mark "Peña".
 */

/**
 * Add redaction marks to the document.
 *
 * Marks are annotations: reviewable and deletable until export, and saved as-is in `.scribe` files.
 * Every non-`.scribe` export removes the marked content from the output rather than covering it.
 *
 * A `bbox` spec produces one mark group; a `text` spec produces one group per occurrence.
 *
 * @param {ScribeDoc} doc
 * @param {Array<RedactionSpec>} redactions
 * @returns {{ marksAdded: number, groups: Array<{ page: number, groupId: string, bbox: bbox }> }}
 */
export function addRedactions(doc, redactions) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, redactions.map((r) => r.page));
  // Continue numbering above every existing rd-N group so ids stay unique across
  // calls and across a .scribe restore. (Imported PDF /Redact marks use _pdf_* ids.)
  let groupN = 0;
  for (const pageAnnots of doc.annotations.pages) {
    for (const annot of pageAnnots) {
      if (annot.type !== 'redact') continue;
      const m = /^rd-(\d+)$/.exec(annot.groupId);
      if (m) groupN = Math.max(groupN, Number(m[1]) + 1);
    }
  }

  let marksAdded = 0;
  /** @type {Array<{ page: number, groupId: string, bbox: bbox }>} */
  const groups = [];

  for (const spec of redactions) {
    const pageAnnots = doc.annotations.pages[spec.page];
    if (!pageAnnots) continue;
    if (!spec.bbox && !spec.text) throw new Error('Each redaction must specify either bbox or text.');
    if (spec.bbox && spec.text) throw new Error('A redaction must specify bbox or text, not both.');

    if (spec.bbox) {
      const groupId = `rd-${groupN++}`;
      const bbox = {
        left: spec.bbox.left, top: spec.bbox.top, right: spec.bbox.right, bottom: spec.bbox.bottom,
      };
      pageAnnots.push({ type: 'redact', bbox, groupId });
      marksAdded++;
      groups.push({ page: spec.page, groupId, bbox: { ...bbox } });
      continue;
    }

    const pageObj = doc.pageStore.readOnlyPage(spec.page);
    if (!pageObj) continue;
    /** @type {Map<string, OcrWord>} */
    const wordsById = new Map();
    for (const word of ocr.getPageWords(pageObj)) wordsById.set(word.id, word);

    for (const match of ocr.getDocMatches(spec.text, [pageObj], { matchAccents: spec.matchAccents })) {
      const groupId = `rd-${groupN++}`;
      /** @type {Array<bbox>} */
      const groupBboxes = [];
      // One rect per run of adjacent same-line words, unioned in the line's orientation frame (where word bboxes live) before mapping to page space.
      /** @type {?{ line: OcrLine, lastIdx: number, bbox: bbox }} */
      let run = null;
      for (const id of match.wordIds) {
        const word = wordsById.get(id);
        if (!word) continue;
        const idx = word.line.words.indexOf(word);
        if (run && word.line === run.line && idx === run.lastIdx + 1) {
          run.bbox.left = Math.min(run.bbox.left, word.bbox.left);
          run.bbox.top = Math.min(run.bbox.top, word.bbox.top);
          run.bbox.right = Math.max(run.bbox.right, word.bbox.right);
          run.bbox.bottom = Math.max(run.bbox.bottom, word.bbox.bottom);
          run.lastIdx = idx;
          continue;
        }
        if (run) groupBboxes.push(bboxToPageSpace(run.bbox, run.line.orientation, pageObj.dims));
        run = { line: word.line, lastIdx: idx, bbox: { ...word.bbox } };
      }
      if (run) groupBboxes.push(bboxToPageSpace(run.bbox, run.line.orientation, pageObj.dims));

      for (const bbox of groupBboxes) {
        pageAnnots.push({ type: 'redact', bbox, groupId });
        marksAdded++;
      }
      if (groupBboxes.length > 0) {
        groups.push({ page: spec.page, groupId, bbox: calcBboxUnion(groupBboxes) });
      }
    }
  }

  doc.docHistory.recordAnnots(undoSnap, 'Marked for redaction');
  return { marksAdded, groups };
}

/**
 * @typedef {Object} LinkSpec
 * @property {number} page - Page index (0-based).
 * @property {bbox} bbox - Clickable region, page coords (top-left origin, same frame as OCR words).
 * @property {string} [uri] - External URL target.
 * @property {{ pageIndex: number, yFrac?: number, view?: Array<string|number|null> }} [dest] - Internal page target.
 *   `view` is the raw PDF destination tail to write on export, defaulting to a page-level `['Fit']`.
 *   `yFrac` positions in-app navigation and is not written to the PDF unless carried by `view`.
 */

/**
 * Add link annotations to the document.
 *
 * Each spec targets either an external URL (`uri`) or an internal page jump (`dest`), never both.
 *
 * @param {ScribeDoc} doc
 * @param {Array<LinkSpec>} links
 * @returns {{ linksAdded: number }}
 */
export function addLinks(doc, links) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, links.map((l) => l.page));
  let linksAdded = 0;
  for (const spec of links) {
    const pageAnnots = doc.annotations.pages[spec.page];
    if (!pageAnnots) continue;
    if (!spec.uri && !spec.dest) throw new Error('Each link must specify either uri or dest.');
    if (spec.uri && spec.dest) throw new Error('A link must specify uri or dest, not both.');
    const bbox = {
      left: spec.bbox.left, top: spec.bbox.top, right: spec.bbox.right, bottom: spec.bbox.bottom,
    };
    if (spec.uri) {
      pageAnnots.push({ type: 'link', bbox, uri: spec.uri });
    } else {
      /** @type {OutlineDest} */
      const dest = { pageIndex: spec.dest.pageIndex, view: Array.isArray(spec.dest.view) ? [...spec.dest.view] : ['Fit'] };
      if (spec.dest.yFrac !== undefined) dest.yFrac = spec.dest.yFrac;
      pageAnnots.push({ type: 'link', bbox, dest });
    }
    linksAdded++;
  }
  doc.docHistory.recordAnnots(undoSnap, links.length === 1 ? 'Added link' : 'Added links');
  return { linksAdded };
}

/**
 * Remove link annotations.
 * @param {ScribeDoc} doc
 * @param {{ page?: number }} [filter] - Omit to remove every link.
 *   `page` narrows to one page.
 */
export function removeLinks(doc, filter) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, filter?.page != null ? [filter.page] : null);
  for (let p = 0; p < doc.annotations.pages.length; p++) {
    if (filter?.page != null && filter.page !== p) continue;
    doc.annotations.pages[p] = doc.annotations.pages[p].filter((a) => a.type !== 'link');
  }
  doc.docHistory.recordAnnots(undoSnap, 'Removed links');
}

/**
 * Remove redaction marks.
 * @param {ScribeDoc} doc
 * @param {{ page?: number, groupId?: string }} [filter] - Omit to remove every mark.
 *   `page` narrows to one page, `groupId` to one mark group.
 */
export function removeRedactions(doc, filter) {
  const undoSnap = doc.docHistory.snapshotAnnots(doc.annotations, filter?.page != null ? [filter.page] : null);
  for (let p = 0; p < doc.annotations.pages.length; p++) {
    if (filter?.page != null && filter.page !== p) continue;
    doc.annotations.pages[p] = doc.annotations.pages[p]
      .filter((a) => a.type !== 'redact' || (filter?.groupId != null && a.groupId !== filter.groupId));
  }
  doc.docHistory.recordAnnots(undoSnap, 'Removed redaction marks');
}
