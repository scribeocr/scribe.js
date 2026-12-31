import { calcBboxUnion, calcBoxOverlap, getRandomAlphanum } from '../utils/miscUtils.js';

/**
 * @param {number} n
 * @param {dims} dims
 * @property {number} n - Page number (index 0)
 * @property {dims} dims - Dimensions of OCR
 * @property {number} angle - Angle of page (degrees)
 * @property {Array<OcrLine>} lines -
 */
export function OcrPage(n, dims) {
  /** @type {number} */
  this.n = n;
  /** @type {dims} */
  this.dims = dims;
  /** @type {number} - Angle of page (degrees) */
  this.angle = 0;
  /** @type {Array<OcrPar>} */
  this.pars = [];
  /** @type {Array<OcrLine>} */
  this.lines = [];
  /**
   * Horizontal graphic lines drawn on the page.
   * Coordinates are in the same top-left space as line bboxes.
   * Populated only at PDF import, so OCR pages have none.
   * @type {Array<{y: number, left: number, right: number}>}
   */
  this.graphicLines = [];
  /**
   * Detected data-table regions, one bounding box per table rather than per column, in the same top-left coordinate space as line bboxes.
   * Populated only at PDF import and consumed during that same import, so OCR pages have none.
   * Exempts a table's cells from the lone-number and line-number-column furniture rules, which would otherwise mistype them as furniture.
   * @type {Array<{left: number, top: number, right: number, bottom: number}>}
   */
  this.tableBoxes = [];
  /** @type {TextSource} */
  this.textSource = null;
}

/**
 * Semantic role of a paragraph.
 * 'pagenum' is a line holding only the page number, bare or wrapped, e.g. "5", "- 6 -", "Page 6".
 * A lone number in the margin that was not read as the page number is a 'header' or 'footer'.
 * 'header' and 'footer' are running furniture such as a running head, a court/docket header, or a Bates number, split by which half of the page they sit in.
 * 'blockquote' is a quotation set off by indentation from both margins.
 * 'linenum' is the left-margin column of integers, one per text line, found in legal depositions and pleadings.
 * The layout engine splits a number fused into a body line into its own 'linenum' line.
 * The printed values themselves are recorded on the lines as `OcrLine.pageNum` and `OcrLine.lineNum`.
 * @typedef {'title' | 'body' | 'footnote' | 'endnote' | 'pagenum' | 'blockquote' | 'header' | 'footer' | 'linenum'} ParType
 */

/**
 * Return whether a paragraph is a page-number line, header, footer, or line-number column.
 * @param {?{type: ParType}|undefined} par
 * @returns {boolean}
 */
export function parIsFurniture(par) {
  return !!par && (par.type === 'pagenum' || par.type === 'header' || par.type === 'footer' || par.type === 'linenum');
}

/**
 * Whether a paragraph's list marker is already part of its text.
 * PDF and OCR paragraphs carry the enumerator as words on the page, while Markdown and Word imports keep it as metadata only.
 * @param {OcrPar} par
 * @returns {boolean}
 */
export function parMarkerInText(par) {
  const line = par.lines[0];
  // A marker can span words, as "Section 3800." does, so the line's leading text is compared rather than its first word.
  return !!line && line.words.length > 0 && line.words.map((w) => w.text).join(' ').startsWith(/** @type {string} */ (par.marker));
}

/**
 * Whether a word looks like the marker a note paragraph opens with.
 * @param {OcrWord} word
 * @param {?OcrPar} par
 * @returns {boolean}
 */
export function isNoteLeader(word, par) {
  const text = word.text.trim();
  // Unless it equals `par.marker`, a number is a leader only as a superscript, since a note's own text can open with a number.
  return (word.style.sup && /^[\d*†‡]{1,3}[.)\]]?$/.test(text)) || /^[*†‡]{1,3}[.)\]]?$/.test(text) || (!!par && !!par.marker && text === par.marker);
}

/**
 * Splits a footnote reference word into the text before its marker, the marker, and the punctuation after it.
 * @param {OcrWord} word
 * @returns {{head: string, label: string, tail: string}}
 */
export function splitNoteReference(word) {
  const text = word.text.trim();
  const m = /^(.*?)([*†‡]{1,3}|\d{1,3})([.)\]]*)$/.exec(text);
  return m ? { head: m[1], label: m[2], tail: m[3] } : { head: '', label: text, tail: '' };
}

export function ParDebugInfo() {
  /** @type {?string} */
  this.raw = null;
  /** @type {?string} */
  this.sourceType = null;
  /** @type {?string} */
  this.sourceStyle = null;
}

/**
 *
 * @param {OcrPage} page
 * @param {bbox} bbox
 */
export function OcrPar(page, bbox) {
  this.page = page;
  /** @type {bbox} */
  this.bbox = bbox;
  /** @type {Array<OcrLine>} */
  this.lines = [];
  this.id = getRandomAlphanum(8);
  /**
   * Reason for paragraph break.
   * Used for debugging purposes.
   * @type {string}
   */
  this.reason = '';
  /**
   * Type of paragraph indicating its semantic role.
   * @type {ParType}
   */
  this.type = 'body';

  /**
   * The list marker or footnote label the paragraph opens with, as printed.
   * @type {string | null}
   */
  this.marker = null;
  /**
   * The number a paragraph citation names.
   * The paragraphs that continue a numbered paragraph carry its number too.
   * @type {number | null}
   */
  this.parNum = null;
  /**
   * ID of the footnote reference word that links to this footnote.
   * Only set when type === 'footnote'.
   * @type {string | null}
   */
  this.footnoteRefId = null;
  /**
   * Heading depth inferred from the document's marker ladder (1 = top level).
   * Only set when type === 'title', and only when the document has a coherent ladder.
   * @type {number | null}
   */
  this.headingLevel = null;
  this.debug = new ParDebugInfo();
}

export function LineDebugInfo() {
  /** @type {?string} */
  this.raw = null;
}

/**
 * @param {OcrPage} page
 * @param {bbox} bbox
 * @param {Array<number>} baseline
 * @param {?number} ascHeight - Height of median ascender character
 * @param {?number} xHeight - Height of median non-ascender/descender character
 * @property {bbox} bbox - bounding box for line
 * @property {Array<number>} baseline - baseline [slope, offset]
 * @property {?number} ascHeight -
 * @property {?number} xHeight -
 * @property {Array<OcrWord>} words - words in line
 * @property {OcrPage} page - page line belongs to
 * @property {?number} lineNum - printed transcript line number of the row this line lies on
 * @property {?string} pageNum - printed page number of the page or condensed mini-page this line lies on
 * @property {?string} raw - Raw string this object was parsed from.
 *    Exists only for debugging purposes, should be `null` in production contexts.
 */
export function OcrLine(page, bbox, baseline, ascHeight = null, xHeight = null) {
  // These inline comments are required for types to work correctly with VSCode Intellisense.
  // Unfortunately, the @property tags above are not sufficient.
  this.id = getRandomAlphanum(8);
  /** @type {bbox} */
  this.bbox = bbox;
  /** @type {Array<number>} - baseline [slope, offset] */
  this.baseline = baseline;
  /** @type {?number} */
  this.ascHeight = ascHeight;
  /** @type {?number} */
  this.xHeight = xHeight;
  /** @type {Array<OcrWord>} */
  this.words = [];
  /** @type {OcrPage} */
  this.page = page;
  /** @type {OcrPar} */
  this.par = null;
  /** @type {number} */
  this.orientation = 0;
  /**
   * The line number printed beside this line's row on numbered transcript paper.
   * @type {?number}
   */
  this.lineNum = null;
  /**
   * The page number printed on the page, or condensed mini-page, this line lies on.
   * @type {?string}
   */
  this.pageNum = null;
  /** @type {LineDebugInfo} */
  this.debug = new LineDebugInfo();
}

export function WordDebugInfo() {
  /** @type {?string} */
  this.raw = null;
}

/**
 * One reading of a word by one source.
 * @typedef {Object} Reading
 * @property {string} source - The name of the engine or layer that read the word, or `user` for text a person typed.
 * @property {string} text - The text the source read.
 * @property {number} conf - The source's own confidence in this reading, 0 to 100.
 * @property {number} [rank] - The source's own order when it offers several readings: 1 is what it output, 2 its next choice, and so on.
 *   Absent means 1.
 * @property {number} [span] - The number of consecutive words, starting at this one, that the reading covers.
 *   Absent means 1.
 * @property {string} [msg] - A free-form note from the source.
 */

/**
 * @param {OcrLine} line
 * @param {string} id
 * @param {string} text
 * @param {bbox} bbox
 */
export function OcrWord(line, id, text, bbox) {
  /** @type {string} */
  this.text = text;
  /**
   * The sources' readings of this word where they differ, the one equal to `text` first.
   * A consensus layer records every word's readings, agreed or not.
   * @type {Array<Reading>|undefined}
   */
  this.readings = undefined;
  /** @type {Style} */
  this.style = {
    font: null,
    size: null,
    bold: false,
    italic: false,
    underline: false,
    smallCaps: false,
    sup: false,
    dropcap: false,
    color: '#000000',
    opacity: 1,
  };
  /**
   * Initialized to `undefined` (not `null`) so uniform words serialize without the key.
   * @type {Array<StyleRun>|undefined}
   */
  this.styleRuns = undefined;
  /** @type {string} */
  this.lang = 'eng';
  /** @type {number} */
  this.conf = 0;
  /** @type {bbox} */
  this.bbox = bbox;
  /** @type {boolean} Whether another source read this word's position, in the word's last comparison. */
  this.compTruth = false;
  /** @type {boolean} Whether every source compared at this word, in its last comparison, read it as `text`. */
  this.matchTruth = false;
  /** @type {string} */
  this.id = id;
  /** @type {OcrLine} */
  this.line = line;
  /** @type {?Array<OcrChar>} */
  this.chars = null;
  /**
   * @type {boolean} - If `true`, left/right coordinates represent the left/rightmost pixel.
   * If `false`, left/right coordinates represent the start/end of the font bounding box.
   */
  this.visualCoords = true;
  /** @type {WordDebugInfo} */
  this.debug = new WordDebugInfo();
  /**
   * ID of the footnote paragraph that this word references.
   * Only set when this word is a footnote reference (superscript number linking to a footnote).
   * @type {string | null}
   */
  this.footnoteParId = null;
}

/**
 *
 * @param {string} text
 * @param {bbox} bbox
 */
export function OcrChar(text, bbox) {
  /** @type {string} */
  this.text = text;
  /** @type {bbox} */
  this.bbox = bbox;
}

// Force Tagged fields on V8's shared `{ left, top, right, bottom }` shape so integer coordinates stay inline and only fractional coordinates allocate `HeapNumber`s.
// Root the dummy box on `globalThis` so tree-shaking and V8 garbage collection do not drop it.
Reflect.set(globalThis, Symbol.for('scribe.js tagged box'), {
  left: null, top: null, right: null, bottom: null,
});

/**
 * Scale a line's boxes, baseline, heights and font sizes in place.
 * @param {OcrLine} line
 * @param {number} sx - Factor across the page.
 * @param {number} [sy] - Factor down the page.
 * @param {boolean} [round] - Round the boxes and the baseline offset to whole pixels.
 */
function scaleLine(line, sx, sy = sx, round = false) {
  const along = line.orientation % 2 === 1 ? sy : sx;
  const across = line.orientation % 2 === 1 ? sx : sy;
  const boxes = [line.bbox];
  for (const word of line.words) {
    boxes.push(word.bbox);
    if (word.chars) for (const char of word.chars) boxes.push(char.bbox);
    if (word.style.size) word.style.size *= across;
    if (word.styleRuns) for (const run of word.styleRuns) if (run.style.size) run.style.size *= across;
  }
  for (const box of boxes) {
    box.left *= along;
    box.top *= across;
    box.right *= along;
    box.bottom *= across;
    if (round) {
      box.left = Math.round(box.left);
      box.top = Math.round(box.top);
      box.right = Math.round(box.right);
      box.bottom = Math.round(box.bottom);
    }
  }

  if (line.ascHeight) line.ascHeight *= across;
  if (line.xHeight) line.xHeight *= across;

  line.baseline[0] *= across / along;
  line.baseline[1] *= across;
  if (round) line.baseline[1] = Math.round(line.baseline[1]);
}

/**
 * Scale a page's lines, paragraph boxes, graphic lines, table boxes, angle, and dimensions in place.
 * @param {OcrPage} page
 * @param {number} sx - Factor across the page.
 * @param {number} [sy] - Factor down the page.
 * @param {boolean} [round] - Round the boxes and baseline offsets of lines, words and characters to whole pixels.
 */
function scalePage(page, sx, sy = sx, round = false) {
  for (const line of page.lines) scaleLine(line, sx, sy, round);
  for (const par of page.pars || []) {
    if (par.lines.length > 0) par.bbox = calcBboxUnion(par.lines.map((line) => line.bbox));
  }
  for (const graphicLine of page.graphicLines || []) {
    graphicLine.y *= sy;
    graphicLine.left *= sx;
    graphicLine.right *= sx;
  }
  for (const box of page.tableBoxes || []) {
    box.left *= sx;
    box.top *= sy;
    box.right *= sx;
    box.bottom *= sy;
  }
  if (sx !== sy) page.angle = Math.atan(Math.tan(page.angle * (Math.PI / 180)) * (sy / sx)) * (180 / Math.PI);

  page.dims.width *= sx;
  page.dims.height *= sy;
}

/**
 *
 * @param {OcrLine} lineObj
 */
export const getPrevLine = (lineObj) => {
  // While lines have no unique ID, word IDs are assumed unique.
  // Therefore, lines are identified using the ID of the first word.
  if (!lineObj.words[0]) throw new Error('All lines must contain >=1 word');
  const lineIndex = lineObj.page.lines.findIndex((elem) => elem.words?.[0]?.id === lineObj.words[0].id);
  if (lineIndex < 1) return null;
  return lineObj.page.lines[lineIndex - 1];
};

/**
 *
 * @param {OcrLine} lineObj
 */
export const getNextLine = (lineObj) => {
  // While lines have no unique ID, word IDs are assumed unique.
  // Therefore, lines are identified using the ID of the first word.
  if (!lineObj.words[0]) throw new Error('All lines must contain >=1 word');
  const lineIndex = lineObj.page.lines.findIndex((elem) => elem.words?.[0]?.id === lineObj.words[0].id);
  if (lineIndex + 1 >= lineObj.page.lines.length) return null;
  return lineObj.page.lines[lineIndex + 1];
};

/**
 * @param {OcrPage} page
 * @param {string} id
 */
const getPageWord = (page, id) => {
  for (let i = 0; i < page.lines.length; i++) {
    for (let j = 0; j < page.lines[i].words.length; j++) {
      if (page.lines[i].words[j].id === id) return page.lines[i].words[j];
    }
  }

  return null;
};

/**
 * Replace `oldWords` in `line` with `newWords`.
 * Adjusts multi-word reading spans on earlier words, dropping readings that cover only part of `oldWords` when `newWords` is non-empty.
 * @param {OcrLine} line
 * @param {Array<OcrWord>} oldWords
 * @param {Array<OcrWord>} [newWords] - Omit or pass an empty array to delete `oldWords`.
 */
const replaceLineWords = (line, oldWords, newWords = []) => {
  line.words.forEach((word, i) => {
    if (oldWords.includes(word) || !word.readings?.some((r) => r.span)) return;
    word.readings = word.readings.flatMap((r) => {
      const covered = line.words.slice(i, i + (r.span || 1));
      const replacedN = covered.filter((w) => oldWords.includes(w)).length;
      if (replacedN === 0) return [r];
      if (newWords.length > 0 && replacedN < oldWords.length) return [];
      /** @type {Reading} */
      const kept = { ...r, span: covered.length - replacedN + newWords.length };
      if (kept.span === 1) delete kept.span;
      return [kept];
    });
  });
  const at = line.words.findIndex((w) => oldWords.includes(w));
  line.words = line.words.filter((w) => !oldWords.includes(w));
  line.words.splice(at, 0, ...newWords);
};

/**
 * Delete word with id on a given page.
 * @param {OcrPage} page
 * @param {Array<string>} ids
 */
const deletePageWords = (page, ids) => {
  for (let i = 0; i < page.lines.length; i++) {
    for (let j = 0; j < page.lines[i].words.length; j++) {
      const idsIndex = ids.indexOf(page.lines[i].words[j].id);
      if (idsIndex >= 0) {
        // Delete the ID from the list
        ids.splice(idsIndex, 1);
        replaceLineWords(page.lines[i], [page.lines[i].words[j]]);
        // Subtract 1 from j to account for the fact that the array just got one element shorter
        j--;
        // If there are no words left in this line, delete the line
        if (page.lines[i].words.length === 0) {
          const line = page.lines[i];
          page.lines.splice(i, 1);
          const par = line.par;
          if (par) {
            const at = par.lines.indexOf(line);
            if (at >= 0) par.lines.splice(at, 1);
            if (par.lines.length === 0) {
              const k = page.pars.indexOf(par);
              if (k >= 0) page.pars.splice(k, 1);
            }
          }
          i--;
          break;
        // If there are still words in this line, re-calculate the line bounding box.
        // To avoid duplicative calculations this only happens once at the end of the line or after all ids have been deleted.
        } else if (j + 1 === page.lines[i].words.length || ids.length === 0) {
          ocr.updateLineBbox(page.lines[i]);
        }
        // Return if all ids have been deleted.
        if (ids.length === 0) return;
      }
    }
  }
};

/**
 * @param {OcrPage} page
 */
const getPageWords = (page) => {
  const words = [];
  for (let i = 0; i < page.lines.length; i++) {
    words.push(...page.lines[i].words);
  }
  return words;
};

/**
 * Return a comparison key for the words on `page` that PDF export writes.
 * Includes hidden words on pages with `textSource === 'pdf'`, and all words except lifted form-field values and typed fill text on other pages.
 * @param {OcrPage} page
 * @returns {string}
 */
export const writableWordsKey = (page) => {
  /** @type {Array<string>} */
  const keys = [];
  for (const line of page.lines) {
    for (const word of line.words) {
      if (page.textSource === 'pdf' ? word.style.opacity !== 0 : /^word_\d+_(f|txt)/.test(word.id)) continue;
      keys.push(`${word.id}\t${word.text}\t${word.bbox.left},${word.bbox.top},${word.bbox.right},${word.bbox.bottom}`);
    }
  }
  return keys.sort().join('\n');
};

/**
 * Return an array of all characters used in the provided OCR data.
 * Used for subsetting fonts to only the necessary characters.
 * @param {Array<OcrPage>} ocrPageArr
 */
const getDistinctChars = (ocrPageArr) => {
  const charsAll = {};
  for (const ocrPage of ocrPageArr) {
    for (const ocrLine of ocrPage.lines) {
      for (const ocrWord of ocrLine.words) {
        ocrWord.text.split('').forEach((x) => {
          charsAll[x] = true;
        });
      }
    }
  }
  return Object.keys(charsAll);
};

/**
 * @param {OcrLine} line
 */
export const getLineText = (line) => {
  let text = '';
  for (let i = 0; i < line.words.length; i++) {
    text += `${line.words[i].text}`;
    if (i < line.words.length - 1) text += ' ';
  }
  return text;
};

/**
 * @param {OcrPar} par
 */
export const getParText = (par) => {
  let text = '';
  for (let i = 0; i < par.lines.length; i++) {
    if (i > 0) text += ' ';
    text += getLineText(par.lines[i]);
  }
  return text;
};

/**
 * @param {OcrPage} page
 */
const getPageText = (page) => {
  let text = '';
  for (let i = 0; i < page.lines.length; i++) {
    if (i > 0) text += '\n';
    text += getLineText(page.lines[i]);
  }
  return text;
};

/**
 * Get text from words in a specific region of the page.
 * This is a simple helper function that is used primarily for testing.
 * The actual logic for checking whether words are in a specific layout area
 * is more complex and is handled elsewhere.
 * @param {OcrPage} page
 * @param {bbox} bbox
 */
const getRegionText = (page, bbox) => {
  const regionWords = /** @type {OcrWord[]} */ ([]);

  for (let i = 0; i < page.lines.length; i++) {
    const line = page.lines[i];
    for (let j = 0; j < line.words.length; j++) {
      const word = line.words[j];
      if (calcBoxOverlap(word.bbox, bbox) > 0) {
        regionWords.push(word);
      }
    }
  }

  if (regionWords.length === 0) return '';

  let text = '';

  for (let i = 0; i < regionWords.length; i++) {
    if (i > 0 && regionWords[i - 1].line !== regionWords[i].line) {
      text += '\n';
    } else if (i > 0) {
      text += ' ';
    }

    text += regionWords[i].text;
  }

  return text;
};

/**
 * Calculates adjustments to line x and y coordinates needed to auto-rotate the page.
 * This is the rotation applied to the first word in the line (not the entire line bbox).
 * @param {OcrLine} line
 * @param {number} [angle] - Rotation angle in degrees, defaulting to `line.page.angle`.
 */
function calcLineStartAngleAdj(line, angle = line.page.angle) {
  if (!line.words[0]) {
    console.log('No words in line, report as bug.');
    return { x: 0, y: 0 };
  }

  const dims = line.page.dims;
  const sinAngle = Math.sin(-angle * (Math.PI / 180));
  const cosAngle = Math.cos(-angle * (Math.PI / 180));

  // Use the bounding box that is closest to the left bound of the line.
  // Note that we intentionally use real characters here, rather than predicting the baseline using the line bounding box and `baseline`,
  // as the latter was found to sometimes lead to incoherent results.
  let bbox;
  const char0Bbox = line.words[0]?.chars?.[0]?.bbox;
  if (char0Bbox) {
    bbox = char0Bbox;
  } else {
    bbox = line.words[0].bbox;
  }

  const width = line.orientation % 2 === 0 ? dims.width : dims.height;
  const height = line.orientation % 2 === 0 ? dims.height : dims.width;

  const bboxRot = rotateBbox(bbox, cosAngle, sinAngle, width, height);

  return { x: bboxRot.left - bbox.left, y: bboxRot.bottom - bbox.bottom };
}

/**
 * Calculates adjustments to word x and y coordinates needed to auto-rotate the page.
 * The numbers returned are *in addition* to the adjustment applied to the entire line (calculated by `calcLineStartAngleAdj`).
 *
 * @param {OcrWord} word
 */
function calcWordAngleAdj(word) {
  const { angle } = word.line.page;

  if (Math.abs(angle ?? 0) > 0.05) {
    const sinAngle = Math.sin(angle * (Math.PI / 180));
    const cosAngle = Math.cos(angle * (Math.PI / 180));

    const x = word.bbox.left - word.line.bbox.left;
    const y = word.bbox.bottom - (word.line.bbox.bottom + word.line.baseline[1]);

    if (word.style.sup || word.style.dropcap) {
      const tanAngle = sinAngle / cosAngle;
      const angleAdjYSup = (y - (x * tanAngle)) * cosAngle - y;

      const angleAdjXSup = angle > 0 ? 0 : angleAdjYSup * tanAngle;

      return { x: 0 - angleAdjXSup, y: angleAdjYSup };
    }
    const angleAdjXBaseline = x / cosAngle - x;
    return { x: angleAdjXBaseline, y: 0 };
  }

  return { x: 0, y: 0 };
}

const LIGATURE_ANY_RE = /[ĲĳŉǱǲǳǄǅǆǇǈǉǊǋǌﬀﬁﬂﬃﬄﬅﬆ]/;
const LIGATURE_ALL_RE = /[ĲĳŉǱǲǳǄǅǆǇǈǉǊǋǌﬀﬁﬂﬃﬄﬅﬆ]/g;
const LIGATURE_MAP = {
  Ĳ: 'IJ',
  ĳ: 'ij',
  ŉ: 'ʼn',
  Ǳ: 'DZ',
  ǲ: 'Dz',
  ǳ: 'dz',
  Ǆ: 'DŽ',
  ǅ: 'Dž',
  ǆ: 'dž',
  Ǉ: 'LJ',
  ǈ: 'Lj',
  ǉ: 'lj',
  Ǌ: 'NJ',
  ǋ: 'Nj',
  ǌ: 'nj',
  ﬀ: 'ff',
  ﬁ: 'fi',
  ﬂ: 'fl',
  ﬃ: 'ffi',
  ﬄ: 'ffl',
  ﬅ: 'ſt',
  ﬆ: 'st',
};

/**
 * Replace ligatures with individual ascii characters.
 * @param {string} text
 */
function replaceLigatures(text) {
  if (!LIGATURE_ANY_RE.test(text)) return text;
  return text.replace(LIGATURE_ALL_RE, (m) => LIGATURE_MAP[m]);
}

const LIGATURE_INVERSE = Object.fromEntries(Object.entries(LIGATURE_MAP).map(([lig, expansion]) => [expansion, lig]));

// The two character classes and the map all hold the soft hyphen (U+00AD), which has no visible glyph, after the minus sign.
const ASCII_PUNCT_ANY_RE = /[‘’‚‛′`´“”„‟″‐‑‒–—−­…]/;
const ASCII_PUNCT_ALL_RE = /[‘’‚‛′`´“”„‟″‐‑‒–—−­…]/g;
const ASCII_PUNCT_MAP = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'", '`': "'", '´': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '−': '-', '­': '-',
  '…': '...',
};

/**
 * Replaces typographic punctuation with its ASCII form.
 * @param {string} text
 * @returns {string}
 */
function asciiPunctuation(text) {
  if (!ASCII_PUNCT_ANY_RE.test(text)) return text;
  return text.replace(ASCII_PUNCT_ALL_RE, (m) => ASCII_PUNCT_MAP[m]);
}

// Skip NFD/NFC normalization for non-ASCII punctuation and symbols, which are far more common than accented letters in English text.
const SEARCH_KEY_FOLD_RE = /[\u00c0-\u024f\u1e00-\u1eff\u212a\u212b\ufb00-\ufb06«»‹›\p{M}]/u;
const LATIN_MARKS_RE = /(\p{Script=Latin})\p{M}+/gu;
const SEARCH_KEY_ALL_RE = /[ßœæ«»‹›]/g;
const SEARCH_KEY_MAP = {
  ß: 'ss', œ: 'oe', æ: 'ae', '«': '"', '»': '"', '‹': "'", '›': "'",
};

/**
 * Return the normalized form of `text` used by Find, quote highlights, and quote redactions.
 * By default, folds case, ligatures, accents on Latin letters, guillemets, and typographic punctuation.
 * Also expands ß, œ, and æ to "ss", "oe", and "ae".
 * Applying it to its own output must return that output unchanged, since callers may key text that was already normalized.
 * @param {string} text
 * @param {boolean} [matchAccents=false] - Ignore only case and typographic punctuation.
 * @returns {string}
 */
function searchKey(text, matchAccents = false) {
  const lower = text.toLowerCase();
  if (matchAccents) return asciiPunctuation(lower);
  // A loop and not a regular expression, which costs more to enter than a plain word takes to scan.
  let plain = true;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    // The backtick is the one ASCII character `asciiPunctuation` replaces.
    if (code > 0x7f || code === 0x60) {
      plain = false;
      break;
    }
  }
  if (plain) return lower;
  if (!SEARCH_KEY_FOLD_RE.test(lower)) return asciiPunctuation(lower);
  // Use NFD with replaceLigatures because NFKD also turns superscript 2 into plain "2".
  const folded = replaceLigatures(lower).normalize('NFD').replace(LATIN_MARKS_RE, '$1').normalize('NFC');
  return asciiPunctuation(folded.replace(SEARCH_KEY_ALL_RE, (m) => SEARCH_KEY_MAP[m]));
}

/**
 * The source name a page's own readings carry.
 * @param {OcrPage} page
 */
export const readingSource = (page) => (page.textSource === 'scribe.js' || page.textSource === 'tesseract' ? 'scribe' : (page.textSource || 'unknown'));

/**
 * The distinct readings of a word, with the sources behind each.
 * Two readings share a group when the comparison function counts them as equal and they cover the same number of words.
 * The group holding `word.text` comes first and is marked `own`.
 * @param {OcrWord} word
 * @returns {Array<{text: string, span: number, own: boolean, readings: Array<Reading>}>}
 */
function groupReadings(word) {
  const key = (/** @type {string} */ text, /** @type {number} */ span) => `${span}\u0000${asciiPunctuation(replaceLigatures(text))}`;
  const ownKey = key(word.text, 1);
  /** @type {Map<string, {text: string, span: number, own: boolean, readings: Array<Reading>}>} */
  const groups = new Map();
  for (const r of word.readings || []) {
    const span = r.span || 1;
    const k = key(r.text, span);
    let g = groups.get(k);
    if (!g) {
      g = {
        text: k === ownKey ? word.text : r.text, span, own: k === ownKey, readings: [],
      };
      groups.set(k, g);
    }
    g.readings.push(r);
  }
  const list = [...groups.values()];
  const i = list.findIndex((g) => g.own);
  if (i > 0) list.unshift(list.splice(i, 1)[0]);
  return list;
}

/**
 * The ligature codepoint that is, or expands to, `text`.
 * @param {string} text
 * @returns {?string}
 */
function ligatureForText(text) {
  if (LIGATURE_MAP[text]) return text;
  return LIGATURE_INVERSE[text] || null;
}

/**
 * Escapes XML in a string
 * @param {String} string String to escape
 * @return {String} Escaped version of a string
 */
function escapeXml(string) {
  return string.replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Re-calculate bbox for line
 * @param {OcrLine} line
 * @param {boolean} adjustBaseline - Adjust baseline so that there is no visual change due to this function.
 *
 * `adjustBaseline` should generally be `true`, as calling `updateLineBbox` is not expected to change the appearance of the baseline.
 * The only case where this argument is `false` is when the baseline is adjusted elsewhere in the code,
 * notably in `rotateLine`.
 */
function updateLineBbox(line, adjustBaseline = true) {
  const lineboxBottomOrig = line.bbox.bottom;

  const wordBoxArr = line.words.map((x) => x.bbox);

  line.bbox = calcBboxUnion(wordBoxArr);

  if (adjustBaseline) line.baseline[1] += (lineboxBottomOrig - line.bbox.bottom);
}

/**
 * Re-calculate bbox for word from character-level bboxes.
 * @param {OcrWord} word
 */
function calcWordBbox(word) {
  if (!word.chars || word.chars.length === 0) return;

  const charBoxArr = word.chars.map((x) => x.bbox);

  word.bbox = calcBboxUnion(charBoxArr);
}

/**
 * Rotates bounding box.
 * Should not be used for lines--use `rotateLine` instead.
 * @param {bbox} bbox
 * @param {number} cosAngle
 * @param {number} sinAngle
 * @param {number} width
 * @param {number} height
 */
function rotateBbox(bbox, cosAngle, sinAngle, width, height) {
  // This math is technically only correct when the angle is 0, as that is the only time when
  // the left/top/right/bottom bounds exactly match the corners of the rectangle the line was printed in.
  // This is generally fine for words (as words are generally short),
  // but results in significantly incorrect results for lines.

  const bboxOut = { ...bbox };

  const xCenter = width / 2;
  const yCenter = height / 2;

  bboxOut.left = cosAngle * (bbox.left - xCenter) - sinAngle * (bbox.bottom - yCenter) + xCenter;
  bboxOut.right = cosAngle * (bbox.right - xCenter) - sinAngle * (bbox.bottom - yCenter) + xCenter;
  bboxOut.top = sinAngle * (bbox.left - xCenter) + cosAngle * (bbox.top - yCenter) + yCenter;
  bboxOut.bottom = sinAngle * (bbox.left - xCenter) + cosAngle * (bbox.bottom - yCenter) + yCenter;

  return bboxOut;
}

/**
 * Map a bbox from the frame a line of `orientation` is stored in to page space.
 * @param {bbox} bbox
 * @param {number} orientation
 * @param {dims} dims
 * @returns {bbox}
 */
export function bboxToPageSpace(bbox, orientation, dims) {
  const { width: w, height: h } = dims;
  if (orientation === 1) {
    return {
      left: w - bbox.bottom, top: bbox.left, right: w - bbox.top, bottom: bbox.right,
    };
  }
  if (orientation === 2) {
    return {
      left: w - bbox.right, top: h - bbox.bottom, right: w - bbox.left, bottom: h - bbox.top,
    };
  }
  if (orientation === 3) {
    return {
      left: bbox.top, top: h - bbox.right, right: bbox.bottom, bottom: h - bbox.left,
    };
  }
  return { ...bbox };
}

/**
 * Map a page-space bbox into the frame a line of `orientation` is stored in.
 * @param {bbox} box - bbox in page space.
 * @param {number} orientation - line orientation (0-3).
 * @param {dims} pageDims
 * @returns {bbox} bbox in the line's orientation frame.
 */
export function bboxFromPageSpace(box, orientation, pageDims) {
  const { width: w, height: h } = pageDims;
  if (orientation === 1) {
    return {
      left: box.top, top: w - box.right, right: box.bottom, bottom: w - box.left,
    };
  }
  if (orientation === 2) {
    return {
      left: w - box.right, top: h - box.bottom, right: w - box.left, bottom: h - box.top,
    };
  }
  if (orientation === 3) {
    return {
      left: h - box.bottom, top: box.left, right: h - box.top, bottom: box.right,
    };
  }
  return { ...box };
}

/**
 * Rotates line bounding box (modifies in place).
 * @param {OcrLine} line
 * @param {number} angle
 * @param {?dims} dims
 * @param {boolean} useCharLevel - Use character-level bounding boxes for rotation (if they exist).
 *    This option should only be enabled during the import process.
 *    Once users have edited the data, some words may have incorrect character-level data.
 */
function rotateLine(line, angle, dims = null, useCharLevel = false) {
  // If the angle is 0 (or very close) return early.
  if (Math.abs(angle) <= 0.05) return;

  // TODO: Is there ever a reason to use the page dims instead of the line dims?
  const dims1 = dims || line.page.dims;

  const sinAngle = Math.sin(angle * (Math.PI / 180));
  const cosAngle = Math.cos(angle * (Math.PI / 180));

  // Add preprocessing angle to baseline angle
  const { baseline } = line;
  const baselineAngleRadXML = Math.atan(baseline[0]);
  const baselineAngleRadAdj = angle * (Math.PI / 180);
  const baselineAngleRadTotal = Math.tan(baselineAngleRadXML + baselineAngleRadAdj);

  for (let i = 0; i < line.words.length; i++) {
    const word = line.words[i];
    if (useCharLevel && word.chars && word.chars.length > 0) {
      for (let j = 0; j < word.chars.length; j++) {
        const char = word.chars[j];
        char.bbox = rotateBbox(char.bbox, cosAngle, sinAngle, dims1.width, dims1.height);
      }
      ocr.calcWordBbox(word);
    } else {
      word.bbox = rotateBbox(word.bbox, cosAngle, sinAngle, dims1.width, dims1.height);
    }
  }

  // Re-calculate line bbox by rotating original line bbox
  const lineBoxRot = rotateBbox(line.bbox, cosAngle, sinAngle, dims1.width, dims1.height);

  // Re-calculate line bbox by taking union of word bboxes
  updateLineBbox(line, false);

  // Adjust baseline
  const baselineOffsetAdj = lineBoxRot.bottom - line.bbox.bottom;

  const baselineOffsetTotal = baseline[1] + baselineOffsetAdj;

  line.baseline[0] = baselineAngleRadTotal;
  line.baseline[1] = baselineOffsetTotal;
}

/**
 * Clones a page and its paragraphs, lines, words, and chars.
 * Back-references (`line.page`, `line.par`, `word.line`) are rebuilt onto the clone's own objects.
 * @param {OcrPage} page
 * @returns {OcrPage}
 */
export function clonePage(page) {
  const pageNew = new OcrPage(page.n, { ...page.dims });
  pageNew.angle = page.angle;
  pageNew.textSource = page.textSource;
  pageNew.graphicLines = (page.graphicLines || []).map((line) => ({ ...line }));
  pageNew.tableBoxes = (page.tableBoxes || []).map((box) => ({ ...box }));
  const lineMap = new Map();
  for (const line of page.lines) {
    const lineNew = cloneLine(line);
    lineNew.page = pageNew;
    lineMap.set(line, lineNew);
    pageNew.lines.push(lineNew);
  }
  for (const par of page.pars || []) {
    const parNew = new OcrPar(pageNew, { ...par.bbox });
    parNew.lines = par.lines.map((line) => lineMap.get(line)).filter(Boolean);
    parNew.id = par.id;
    parNew.reason = par.reason;
    parNew.type = par.type;
    parNew.marker = par.marker;
    parNew.parNum = par.parNum;
    parNew.footnoteRefId = par.footnoteRefId;
    parNew.headingLevel = par.headingLevel;
    Object.assign(parNew.debug, par.debug);
    for (const lineNew of parNew.lines) lineNew.par = parNew;
    pageNew.pars.push(parNew);
  }
  return pageNew;
}

/**
 * Give imported pages' lines, paragraphs, tables and table columns the ids that every import of the same input gives them.
 * Each id holds a digest of its page's text source, slot, source page, dimensions, lines and tables, then the object's place on the page.
 * Call it once per page, after the converter has settled the page's lines and tables.
 * Footnote references on `pages` follow their notes to the new paragraph ids.
 * @param {Array<{pageObj: OcrPage, dataTables?: ?LayoutDataTablePage, sourcePageN?: ?number}>} pages
 *   `sourcePageN` is the page's index in its source file, set once the page order has been edited.
 * @param {?Set<OcrPar>} [keptPars=null] - Paragraphs that keep the id their file gave them.
 * @returns {{lines: Map<string, string>, pars: Map<string, string>, tables: Map<string, string>}} Old id to new id.
 */
export function assignPageIds(pages, keptPars = null) {
  /** @type {Map<string, string>} */
  const lines = new Map();
  /** @type {Map<string, string>} */
  const pars = new Map();
  /** @type {Map<string, string>} */
  const tables = new Map();
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  for (const { pageObj, dataTables, sourcePageN } of pages) {
    let content = `${pageObj.textSource}|${pageObj.n}|${sourcePageN ?? ''}|${pageObj.dims.width}x${pageObj.dims.height}`;
    for (const line of pageObj.lines) {
      const b = line.bbox;
      content += `\n${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.right)},${Math.round(b.bottom)}|`;
      for (const word of line.words) content += `${word.text} `;
    }
    for (const table of dataTables ? dataTables.tables : []) {
      content += '\nT';
      for (const box of table.boxes) {
        const c = box.coords;
        content += `|${Math.round(c.left)},${Math.round(c.top)},${Math.round(c.right)},${Math.round(c.bottom)}`;
      }
      if (table.rowBounds) content += `|${table.rowBounds.map((y) => Math.round(y)).join(',')}`;
    }
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < content.length; i++) {
      const code = content.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    let rest = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    // The digest opens with a letter, so no id can equal a positional id an hOCR file gives its elements, such as `line_1_5`.
    let digest = chars[10 + (rest % 52)];
    rest = Math.floor(rest / 52);
    for (let i = 0; i < 7; i++) {
      digest += chars[rest % 62];
      rest = Math.floor(rest / 62);
    }

    pageObj.lines.forEach((line, k) => {
      lines.set(line.id, `line_${digest}_${k + 1}`);
      line.id = `line_${digest}_${k + 1}`;
    });
    pageObj.pars.forEach((par, k) => {
      if (keptPars && keptPars.has(par)) return;
      pars.set(par.id, `par_${digest}_${k + 1}`);
      par.id = `par_${digest}_${k + 1}`;
    });
    (dataTables ? dataTables.tables : []).forEach((table, k) => {
      tables.set(table.id, `table_${digest}_${k + 1}`);
      table.id = `table_${digest}_${k + 1}`;
      table.boxes.forEach((box, j) => { box.id = `col_${digest}_${k + 1}_${j + 1}`; });
    });
  }
  // A note can sit on another page than its reference, so the references are rewritten once every page has its ids.
  for (const { pageObj } of pages) {
    for (const line of pageObj.lines) {
      for (const word of line.words) {
        if (word.footnoteParId) word.footnoteParId = pars.get(word.footnoteParId) ?? word.footnoteParId;
      }
    }
  }
  return { lines, pars, tables };
}

/**
 * Assign fresh ids to a cloned page's paragraphs, lines, and words in place.
 * Highlight and text-selection resolve the on-screen selection to words by id, so shared ids would make them act on every copy at once.
 * Within-page links are object references, so renumbering does not break them.
 * @param {OcrPage} page
 * @returns {Map<string, string>} Old word id -> new word id, for remapping external references such as text-edit records.
 */
export function reIdPage(page) {
  /** @type {Map<string, string>} */
  const wordIdMap = new Map();
  if (!page) return wordIdMap;
  /** @type {Map<string, string>} */
  const parIdMap = new Map();
  const lines = new Set(page.lines || []);
  for (const par of page.pars || []) {
    const newId = getRandomAlphanum(8);
    parIdMap.set(par.id, newId);
    par.id = newId;
    for (const line of par.lines || []) lines.add(line);
  }
  for (const line of lines) {
    line.id = getRandomAlphanum(8);
    for (const word of line.words || []) {
      const newId = getRandomAlphanum(8);
      wordIdMap.set(word.id, newId);
      word.id = newId;
    }
  }
  // A footnote reference names its note's paragraph, and the note names the word that refers to it, so both follow the new ids.
  // A reference to a note on another page keeps the id it had.
  for (const line of lines) {
    for (const word of line.words || []) {
      if (word.footnoteParId) word.footnoteParId = parIdMap.get(word.footnoteParId) ?? word.footnoteParId;
    }
  }
  for (const par of page.pars || []) {
    if (par.footnoteRefId) par.footnoteRefId = wordIdMap.get(par.footnoteRefId) ?? par.footnoteRefId;
  }
  return wordIdMap;
}

/**
 * Clones line and included words.  Does not clone page.
 * Should be used rather than `structuredClone` for performance reasons.
 * @param {OcrLine} line
 */
function cloneLine(line) {
  const lineNew = new OcrLine(line.page, { ...line.bbox }, line.baseline.slice(), line.ascHeight, line.xHeight);
  lineNew.id = line.id;
  lineNew.orientation = line.orientation;
  lineNew.lineNum = line.lineNum;
  lineNew.pageNum = line.pageNum;
  Object.assign(lineNew.debug, line.debug);
  for (const word of line.words) {
    const wordNew = cloneWord(word);
    wordNew.line = lineNew;
    lineNew.words.push(wordNew);
  }
  return lineNew;
}

/**
 * Clones word.  Does not clone line or page.
 * Should be used rather than `structuredClone` for performance reasons.
 * @param {OcrWord} word
 */
function cloneWord(word) {
  const wordNew = new OcrWord(word.line, word.id, word.text, { ...word.bbox });
  wordNew.readings = word.readings ? word.readings.map((r) => ({ ...r })) : undefined;
  wordNew.conf = word.conf;
  wordNew.style = { ...word.style };
  if (word.styleRuns) wordNew.styleRuns = word.styleRuns.map((run) => ({ i: run.i, style: { ...run.style } }));
  wordNew.lang = word.lang;
  wordNew.compTruth = word.compTruth;
  wordNew.matchTruth = word.matchTruth;
  wordNew.visualCoords = word.visualCoords;
  Object.assign(wordNew.debug, word.debug);
  wordNew.footnoteParId = word.footnoteParId;
  if (word.chars) {
    wordNew.chars = [];
    for (const char of word.chars) {
      wordNew.chars.push(cloneChar(char));
    }
  }
  return wordNew;
}

/**
 * Clones char.  Does not clone word, line, or page.
 * Should be used rather than `structuredClone` for performance reasons.
 * @param {OcrChar} char
 */
function cloneChar(char) {
  const charNew = new OcrChar(char.text, { ...char.bbox });
  return charNew;
}

/**
 * Resolve a word's style runs into contiguous text segments with full styles.
 * Returns `null` for uniform words.
 * @param {OcrWord} word
 * @returns {?Array<{start: number, end: number, style: Style}>}
 */
export function getWordStyleSegments(word) {
  if (!word.styleRuns || word.styleRuns.length === 0) return null;
  const segments = [];
  let start = 0;
  let style = word.style;
  for (const run of word.styleRuns) {
    segments.push({ start, end: run.i, style });
    start = run.i;
    style = { ...word.style, ...run.style };
  }
  segments.push({ start, end: word.text.length, style });
  return segments.filter((segment) => segment.end > segment.start);
}

/**
 * Gets words that match the provided text.
 * @param {string} text
 * @param {OcrPage} ocrPage
 */
function getMatchingWords(text, ocrPage) {
  text = text.trim().toLowerCase();

  if (!text) return [];
  const textArr = text.split(' ');

  const wordArr = ocr.getPageWords(ocrPage);

  const matchArr = [];

  for (let i = 0; i < wordArr.length - (textArr.length - 1); i++) {
    const word = wordArr[i];

    if (!word.text.toLowerCase().includes(textArr[0])) continue;

    const candArr = wordArr.slice(i, i + textArr.length);
    const candText = candArr.map((x) => x.text).join(' ').toLowerCase();

    if (candText.toLowerCase().includes(text)) {
      matchArr.push(...candArr);
    }
  }

  return matchArr;
}

/**
 * Gets every non-overlapping run of consecutive words whose texts are exactly the quote's words, in page order.
 * @param {string} text
 * @param {OcrPage} ocrPage
 * @returns {Array<Array<OcrWord>>}
 */
function getQuoteRuns(text, ocrPage) {
  const tokens = String(text ?? '').trim().split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return [];
  const words = getPageWords(ocrPage);
  /** @type {Array<Array<OcrWord>>} */
  const runs = [];
  for (let i = 0; i <= words.length - tokens.length; i++) {
    const cand = words.slice(i, i + tokens.length);
    if (cand.every((w, j) => w.text === tokens[j])) {
      runs.push(cand);
      i += tokens.length - 1;
    }
  }
  return runs;
}

/**
 * Gets words in a line that match the provided text.
 * Matching ignores case, accents, ligatures, guillemets, and typographic punctuation by default.
 * @param {string} text
 * @param {OcrLine} line
 * @param {Object} [options]
 * @param {boolean} [options.matchAccents=false] - Ignore only case and typographic punctuation.
 */
function getMatchingWordsInLine(text, line, { matchAccents = false } = {}) {
  text = searchKey(text.trim(), matchAccents);

  if (!text) return [];
  const textArr = text.split(' ');

  const wordArr = line.words;

  const matchArr = [];

  for (let i = 0; i <= wordArr.length - textArr.length; i++) {
    const word = wordArr[i];

    if (!searchKey(word.text, matchAccents).includes(textArr[0])) continue;

    const candArr = wordArr.slice(i, i + textArr.length);
    const candText = searchKey(candArr.map((x) => x.text).join(' '), matchAccents);

    if (candText.includes(text)) {
      matchArr.push(...candArr);
    }
  }

  return matchArr;
}

/**
 * Gets word IDs that match the provided text.
 * Matching ignores case, accents, ligatures, guillemets, and typographic punctuation.
 * @param {string} text
 * @param {OcrPage} ocrPage
 */
function getMatchingWordIds(text, ocrPage) {
  text = searchKey(text.trim());

  if (!text) return [];
  const textArr = text.split(' ');

  const wordArr = ocr.getPageWords(ocrPage);

  const matchIdArr = [];

  for (let i = 0; i < wordArr.length - (textArr.length - 1); i++) {
    const word = wordArr[i];

    if (!searchKey(word.text).includes(textArr[0])) continue;

    const candArr = wordArr.slice(i, i + textArr.length);
    const candText = searchKey(candArr.map((x) => x.text).join(' '));

    if (candText.includes(text)) {
      matchIdArr.push(...candArr.map((x) => x.id));
    }
  }

  return matchIdArr;
}

/**
 * Gets every match of `text` across all pages, in reading order, as one entry per non-overlapping occurrence.
 * Matching ignores case, accents, ligatures, guillemets, and typographic punctuation by default.
 * Each entry's `wordIds[0]` is the occurrence's first (anchor) word.
 * @param {string} text
 * @param {Array<?{n: number, lines: Array<{words: Array<{id: string, text: string}>}>}>} ocrPages
 * @param {Object} [options]
 * @param {boolean} [options.matchAccents=false] - Ignore only case and typographic punctuation.
 * @returns {Array<{pageN: number, wordIds: Array<string>}>}
 */
function getDocMatches(text, ocrPages, { matchAccents = false } = {}) {
  text = searchKey(text.trim(), matchAccents);

  if (!text) return [];
  const textArr = text.split(' ');

  const matches = [];

  for (let p = 0; p < ocrPages.length; p++) {
    const page = ocrPages[p];
    if (!page) continue;

    const wordArr = ocr.getPageWords(page);

    for (let i = 0; i <= wordArr.length - textArr.length; i++) {
      const word = wordArr[i];

      if (!searchKey(word.text, matchAccents).includes(textArr[0])) continue;

      const candArr = wordArr.slice(i, i + textArr.length);
      const candText = searchKey(candArr.map((x) => x.text).join(' '), matchAccents);

      if (candText.includes(text)) {
        matches.push({ pageN: page.n, wordIds: candArr.map((x) => x.id) });
        // Advance past the matched span so overlapping windows don't double-count one occurrence.
        i += textArr.length - 1;
      }
    }
  }

  return matches;
}

/**
 *
 * @param {OcrWord} word
 * @param {'invis' | 'ebook' | 'eval' | 'proof'} displayMode
 * @param {number} [confThreshMed=75]
 * @param {number} [confThreshHigh=85]
 * @param {number} [overlayOpacity=80]
 */
export function getWordFillOpacity(word, displayMode, confThreshMed = 75, confThreshHigh = 85, overlayOpacity = 80) {
  let fillColorHex;
  if (word.conf > confThreshHigh) {
    fillColorHex = '#00ff7b';
  } else if (word.conf > confThreshMed) {
    fillColorHex = '#ffc800';
  } else {
    fillColorHex = '#ff0000';
  }

  const fillColorHexMatch = word.matchTruth ? '#00ff7b' : '#ff0000';

  let opacity;
  let fill;
  // Set current text color and opacity based on display mode selected
  if (displayMode === 'invis') {
    opacity = 0;
    fill = 'black';
  } else if (displayMode === 'ebook') {
    opacity = 1;
    fill = 'black';
  } else if (displayMode === 'eval') {
    opacity = overlayOpacity / 100;
    fill = fillColorHexMatch;
  } else {
    opacity = overlayOpacity / 100;
    fill = fillColorHex;
  }

  return { opacity, fill };
}

/**
 * Serialize the OCR data as JSON.
 * A special function is needed to remove circular references.
 * @param {Array<OcrPage>} pages - Layout data tables.
 * @param {Object} [options]
 * @param {boolean} [options.includeText=false] - Include text properties at page, par, and line level.
 * @param {boolean} [options.includeCharBoxes=true] - Keep per-character bounding boxes (`word.chars`).
 */
export const removeCircularRefsOcr = (pages, options = {}) => {
  const { includeText = false, includeCharBoxes = true } = options;
  const pagesClone = structuredClone(pages);
  pagesClone.forEach((page) => {
    if (!page) return;
    // Add page-level text if requested (must be done before modifying lines)
    if (includeText) {
      // @ts-ignore
      page.text = getPageText(page);
    }

    // Process paragraphs - convert line references to IDs
    page.pars.forEach((par) => {
      // Add par-level text if requested (must be done before deleting lines)
      if (includeText) {
        // @ts-ignore
        par.text = getParText(par);
      }
      // @ts-ignore
      delete par.page;
      // Convert lines array to array of line IDs
      // @ts-ignore
      par.lineIds = par.lines.map((line) => line.id);
      // @ts-ignore
      delete par.lines;
      // Delete debug if all values are empty/null
      if (par.debug && !par.debug.raw && !par.debug.sourceType && !par.debug.sourceStyle) {
        // @ts-ignore
        delete par.debug;
      }
    });

    page.lines.forEach((line) => {
      // Add line-level text if requested
      if (includeText) {
        // @ts-ignore
        line.text = getLineText(line);
      }
      // @ts-ignore
      delete line.page;
      // Store par ID for deserialization
      if (line.par) {
        // @ts-ignore
        line.parId = line.par.id;
      }
      // @ts-ignore
      delete line.par;
      // Delete debug if all values are empty/null
      if (line.debug && !line.debug.raw) {
        // @ts-ignore
        delete line.debug;
      }
      line.words.forEach((word) => {
        // @ts-ignore
        delete word.line;
        if (!includeCharBoxes) {
          // @ts-ignore
          delete word.chars;
        }
        // Delete debug if all values are empty/null
        if (word.debug && !word.debug.raw) {
          // @ts-ignore
          delete word.debug;
        }
      });
    });
  });
  return pagesClone;
};

/**
 * Restores circular references to array of OcrPage objects.
 * Used to restore circular references after deserializing.
 * @param {*} pages
 * @returns {Array<OcrPage>}
 */
export const addCircularRefsOcr = (pages) => {
  pages.forEach((page) => {
    if (!page) return;
    // Remove text property if present (added during export with includeText option)
    // @ts-ignore
    delete page.text;

    page.lines.forEach((line) => {
      // Remove text property if present
      // @ts-ignore
      delete line.text;
      line.page = page;
      // Restore debug object if not present
      if (!line.debug) {
        line.debug = new LineDebugInfo();
      }
      line.words.forEach((word) => {
        word.line = line;
        if (word.footnoteParId === undefined) {
          word.footnoteParId = null;
        }
        // Files from older versions carry a stale boolean `lineNum` on words.
        // @ts-ignore
        delete word.lineNum;
        // Restore debug object if not present
        if (!word.debug) {
          word.debug = new WordDebugInfo();
        }
      });
    });

    // Initialize pars array if not present
    if (!page.pars) {
      page.pars = [];
    }

    // Restore paragraph references
    page.pars.forEach((par) => {
      // Remove text property if present
      // @ts-ignore
      delete par.text;
      par.page = page;
      // Restore debug object if not present
      if (!par.debug) {
        par.debug = new ParDebugInfo();
      }
      // Initialize footnoteRefId to null if not present
      if (par.footnoteRefId === undefined) {
        par.footnoteRefId = null;
      }
      // Initialize headingLevel to null if not present (files from before the field existed)
      if (par.headingLevel === undefined) {
        par.headingLevel = null;
      }
      if (par.marker === undefined) par.marker = null;
      if (par.parNum === undefined) par.parNum = null;
      // Restore lines array from lineIds
      // @ts-ignore
      if (par.lineIds && !par.lines) {
        // @ts-ignore
        par.lines = par.lineIds.map((id) => page.lines.find((line) => line.id === id)).filter((line) => line !== undefined);
        // @ts-ignore
        delete par.lineIds;
      }
      // Initialize lines array if not present
      if (!par.lines) {
        par.lines = [];
      }
    });

    // Restore line.par references from parId
    page.lines.forEach((line) => {
      // @ts-ignore
      if (line.parId !== undefined) {
        // @ts-ignore
        line.par = page.pars.find((par) => par.id === line.parId) || null;
        // @ts-ignore
        delete line.parId;
      } else if (line.par === undefined) {
        line.par = null;
      }
    });
  });
  return pages;
};

/**
 * Updates OCR format to latest version.
 * This function should be modified whenever the OCR data format changes
 * to ensure backward compatibility with older .scribe files.
 * @param {OcrPage[]} pages
 */
export const updateOcrFormat = (pages) => {
  pages.forEach((page) => {
    if (!page) return;
    if (page.textSource === 'stext') page.textSource = 'pdf';
    page.lines.forEach((line) => {
      if (!line.debug) {
        line.debug = new LineDebugInfo();
        // @ts-ignore
        if (line.raw) {
          // @ts-ignore
          line.debug.raw = line.raw;
        }
      }
      // @ts-ignore
      delete line.raw;

      line.words.forEach((word) => {
        if (!word.debug) {
          word.debug = new WordDebugInfo();
          // @ts-ignore
          if (word.raw) {
            // @ts-ignore
            word.debug.raw = word.raw;
          }
        }
        // @ts-ignore
        delete word.raw;
        // Older .scribe files carry `poly` on every word, so drop it here or it re-exports forever.
        // @ts-ignore
        delete word.poly;
        // @ts-ignore
        if (word.alt) {
          const own = readingSource(page);
          /** @type {Array<Reading>} */
          const readings = [{
            source: own, text: word.text, conf: word.conf,
          }];
          // @ts-ignore
          word.alt.forEach((a, i) => {
            const theirs = a.source && a.source !== own;
            readings.push({
              source: a.source || own, text: a.text, conf: a.conf, ...(theirs ? {} : { rank: i + 2 }), ...(a.span > 1 ? { span: a.span } : {}), ...(a.msg ? { msg: a.msg } : {}),
            });
          });
          word.readings = readings;
          // @ts-ignore
          delete word.alt;
        }
      });
    });
  });
};

const ocr = {
  OcrPage,
  OcrPar,
  OcrLine,
  OcrWord,
  OcrChar,
  ParDebugInfo,
  WordDebugInfo,
  LineDebugInfo,
  calcLineStartAngleAdj,
  updateLineBbox,
  calcBboxUnion,
  calcWordBbox,
  calcWordAngleAdj,
  getPageWord,
  getPageWords,
  getDistinctChars,
  getMatchingWords,
  getMatchingWordsInLine,
  getQuoteRuns,
  getMatchingWordIds,
  getDocMatches,
  getPageText,
  getParText,
  getLineText,
  getRegionText,
  getPrevLine,
  getNextLine,
  getWordFillOpacity,
  clonePage,
  assignPageIds,
  reIdPage,
  cloneLine,
  cloneWord,
  cloneChar,
  getWordStyleSegments,
  rotateLine,
  replaceLineWords,
  deletePageWords,
  replaceLigatures,
  asciiPunctuation,
  searchKey,
  groupReadings,
  readingSource,
  ligatureForText,
  scaleLine,
  scalePage,
  escapeXml,
  removeCircularRefsOcr,
  addCircularRefsOcr,
  parIsFurniture,
};

export default ocr;
